import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type Message,
} from '@aws-sdk/client-bedrock-runtime';
import { ModelVerdictSchema, VERDICT_TOOL_SCHEMA, type ModelVerdict } from './schema';
import { log, sleep } from './util';

/**
 * Bedrock Converse transport.
 *
 * Structured output is forced with toolChoice, so the model cannot answer in prose and we
 * never parse free text. A response that still fails schema validation is re-asked with a
 * corrective turn; if it fails again the caller degrades the finding to NEEDS_HUMAN. It is
 * never dropped and never defaulted to FALSE_POSITIVE - that asymmetry is the whole point.
 */

const TOOL_NAME = 'record_verdict';

const RETRYABLE = new Set([
  'ThrottlingException',
  'TooManyRequestsException',
  'ServiceUnavailableException',
  'InternalServerException',
  'ModelTimeoutException',
  'ModelNotReadyException',
  'ServiceQuotaExceededException',
  'RequestTimeout',
  'TimeoutError',
]);

/** Bedrock rejects oversized image blocks. Crops are bounded at capture time by
 *  scan.screenshots.maxCropWidthPx/maxCropHeightPx; this is the backstop. */
export const MAX_IMAGE_BYTES = 3_500_000;

export interface TransportOptions {
  region: string;
  endpoint: string | null;
  modelId: string;
  guardrail: { id: string; version: string } | null;
  inference: { temperature: number; topP: number; maxTokens: number };
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  schemaRepairAttempts: number;
}

export interface TransportResult {
  verdict: ModelVerdict;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  attempts: number;
  /** The exact request we sent, post-redaction, for the provenance transcript. */
  request: unknown;
  rawResponse: unknown;
}

export class SchemaRepairFailure extends Error {
  constructor(message: string, public readonly issues: string[], public readonly rawResponse: unknown) {
    super(message);
    this.name = 'SchemaRepairFailure';
  }
}

export interface Transport {
  invoke(systemPrompt: string, userText: string, image: Buffer | null): Promise<TransportResult>;
}

export class BedrockTransport implements Transport {
  private readonly client: BedrockRuntimeClient;

  constructor(private readonly opts: TransportOptions) {
    this.client = new BedrockRuntimeClient({
      region: opts.region,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      maxAttempts: 1, // retries are handled here so they can be classified and logged
    });
  }

  private buildInput(messages: Message[], systemPrompt: string): ConverseCommandInput {
    return {
      modelId: this.opts.modelId,
      system: [{ text: systemPrompt }],
      messages,
      inferenceConfig: {
        temperature: this.opts.inference.temperature,
        topP: this.opts.inference.topP,
        maxTokens: this.opts.inference.maxTokens,
      },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: TOOL_NAME,
              description: 'Record the conformance verdict for this single accessibility finding.',
              inputSchema: { json: VERDICT_TOOL_SCHEMA as unknown as Parameters<typeof JSON.parse>[0] as never },
            },
          },
        ],
        toolChoice: { tool: { name: TOOL_NAME } },
      },
      ...(this.opts.guardrail
        ? {
            guardrailConfig: {
              guardrailIdentifier: this.opts.guardrail.id,
              guardrailVersion: this.opts.guardrail.version,
            },
          }
        : {}),
    };
  }

  async invoke(systemPrompt: string, userText: string, image: Buffer | null): Promise<TransportResult> {
    const content: ContentBlock[] = [{ text: userText }];
    if (image && image.byteLength <= MAX_IMAGE_BYTES) {
      content.push({ image: { format: 'png', source: { bytes: new Uint8Array(image) } } });
    }

    const messages: Message[] = [{ role: 'user', content }];
    const started = Date.now();
    let attempts = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let lastIssues: string[] = [];
    let lastRaw: unknown = null;

    for (let repair = 0; repair <= this.opts.schemaRepairAttempts; repair += 1) {
      const input = this.buildInput(messages, systemPrompt);
      const response = await this.sendWithRetry(input, (n) => {
        attempts = n;
      });
      lastRaw = response;

      inputTokens += response.usage?.inputTokens ?? 0;
      outputTokens += response.usage?.outputTokens ?? 0;

      const blocks = response.output?.message?.content ?? [];
      const toolUse = blocks.find((b) => 'toolUse' in b && b.toolUse)?.toolUse;

      if (!toolUse) {
        lastIssues = ['model did not call record_verdict'];
        messages.push({ role: 'assistant', content: blocks.length ? blocks : [{ text: '(empty)' }] });
        messages.push({
          role: 'user',
          content: [{ text: 'You must call the record_verdict tool. Do not answer in prose. Call it now.' }],
        });
        continue;
      }

      const parsed = ModelVerdictSchema.safeParse(toolUse.input);
      if (parsed.success) {
        // Invariants (the confidence floor) are enforced once, in the engine, so that no
        // transport implementation can become the place a dismissal slips through.
        return {
          verdict: parsed.data,
          inputTokens,
          outputTokens,
          latencyMs: Date.now() - started,
          attempts,
          request: this.redactRequestForTranscript(input),
          rawResponse: toolUse.input,
        };
      }

      lastIssues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      messages.push({ role: 'assistant', content: blocks });
      messages.push({
        role: 'user',
        content: [
          {
            text:
              'Your record_verdict payload did not satisfy the schema. Fix exactly these problems and call ' +
              `record_verdict again:\n- ${lastIssues.join('\n- ')}`,
          },
        ],
      });
    }

    throw new SchemaRepairFailure(
      `verdict failed schema validation after ${this.opts.schemaRepairAttempts + 1} attempt(s)`,
      lastIssues,
      lastRaw
    );
  }

  /**
   * Invariants we enforce in code rather than trusting the prompt for.
   * Moved to the engine (enforceVerdictInvariants) so the control cannot be bypassed by
   * swapping the transport; kept here only as a doc anchor.
   */
  private redactRequestForTranscript(input: ConverseCommandInput): unknown {
    // Replace image bytes with a descriptor so transcripts stay readable and small.
    const clone = JSON.parse(
      JSON.stringify(input, (key, value) => {
        if (key === 'bytes') return `<png ${Array.isArray(value) ? value.length : 'n'} bytes>`;
        return value;
      })
    );
    return clone;
  }

  private async sendWithRetry(
    input: ConverseCommandInput,
    onAttempt: (n: number) => void
  ): Promise<ConverseCommandOutput> {
    let delay = this.opts.retry.baseDelayMs;
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= this.opts.retry.maxAttempts; attempt += 1) {
      onAttempt(attempt);
      try {
        return await this.client.send(new ConverseCommand(input));
      } catch (err) {
        lastErr = err;
        const name = (err as { name?: string }).name ?? '';
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0;
        const retryable = RETRYABLE.has(name) || status === 429 || status >= 500;

        if (!retryable || attempt === this.opts.retry.maxAttempts) {
          throw decorate(err, this.opts);
        }
        log.warn(`Bedrock ${name || status} on attempt ${attempt}; retrying in ${delay}ms`);
        await sleep(delay);
        delay = Math.min(delay * 2, this.opts.retry.maxDelayMs);
      }
    }
    throw decorate(lastErr, this.opts);
  }
}

/**
 * A configuration or permission failure. These must stop the run immediately rather than
 * degrade hundreds of findings to NEEDS_HUMAN - a whole build of escalations caused by a
 * missing IAM statement is worse than a red stage, because it looks like real work.
 */
export class FatalBedrockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalBedrockError';
  }
}

function decorate(err: unknown, opts: TransportOptions): Error {
  const name = (err as { name?: string }).name ?? 'Error';
  const msg = (err as { message?: string }).message ?? String(err);

  if (name === 'AccessDeniedException') {
    return new FatalBedrockError(
      `Bedrock denied the call (AccessDeniedException). Check that the Jenkins agent role allows ` +
        `bedrock:InvokeModel and bedrock:Converse on ${opts.modelId}, and that model access is enabled in ${opts.region}. ` +
        `Original: ${msg}`
    );
  }
  if (name === 'ResourceNotFoundException') {
    return new FatalBedrockError(
      `Bedrock could not find "${opts.modelId}" in ${opts.region}. If this is an inference profile ARN, confirm the ` +
        `region matches the profile. Original: ${msg}`
    );
  }
  if (name === 'ValidationException') {
    return new FatalBedrockError(`Bedrock rejected the request shape (ValidationException): ${msg}`);
  }
  if (name === 'UnrecognizedClientException' || name === 'InvalidSignatureException' || name === 'CredentialsProviderError') {
    return new FatalBedrockError(
      `Bedrock could not authenticate this caller (${name}). The agent should be using its instance profile; ` +
        `confirm no stale AWS_* credentials are set in the build environment. Original: ${msg}`
    );
  }
  return new Error(`Bedrock call failed (${name}): ${msg}`);
}

/** Dry-run transport: no network, every finding degrades to NEEDS_HUMAN with a reason. */
export class DryRunTransport implements Transport {
  async invoke(_systemPrompt: string, userText: string): Promise<TransportResult> {
    return {
      verdict: {
        verdict: 'NEEDS_HUMAN',
        confidence: 0,
        severity: 'moderate',
        wcagCriteria: [],
        rationale: 'Dry run: no model was invoked, so no machine verdict exists for this finding.',
        userImpact: 'Not assessed in dry-run mode.',
        proposedFix: { summary: 'Not assessed in dry-run mode.', before: '', after: '', fileHint: '', tradeoffs: [] },
        effort: 'M',
        falsePositiveClass: '',
      },
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      attempts: 0,
      request: { dryRun: true, userTextBytes: userText.length },
      rawResponse: { dryRun: true },
    };
  }
}
