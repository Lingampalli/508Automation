import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type Message,
} from '@aws-sdk/client-bedrock-runtime';
import { ModelVerdictSchema, VERDICT_TOOL_SCHEMA, type ModelVerdict } from './schema.js';
import { log, sleep } from './util.js';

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
  /**
   * Set false for a model that rejects a forced toolChoice. The transport detects this at
   * runtime and downgrades once, but declaring it avoids a wasted round trip per finding.
   */
  supportsForcedToolChoice?: boolean;
  /** Set false for a text-only model, e.g. amazon.ergo-1.0. */
  supportsImages?: boolean;
}

/** What the transport had to give up to get an answer, for the provenance record. */
export interface Downgrades {
  toolChoiceRelaxed: boolean;
  imageDropped: boolean;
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
  downgrades?: Downgrades;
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

  private buildInput(messages: Message[], systemPrompt: string, forceTool: boolean): ConverseCommandInput {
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
        // Forcing the specific tool is the strongest guarantee of structured output. Not
        // every Bedrock model accepts it, so the caller can relax it to 'any' - which still
        // requires A tool call, just not a named one - and we only have the single tool
        // anyway, so the practical difference is nil.
        toolChoice: forceTool ? { tool: { name: TOOL_NAME } } : { any: {} },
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

  /** Recognises the two capability rejections worth adapting to rather than failing on. */
  private classifyValidation(message: string): 'tool-choice' | 'image' | 'other' {
    const m = message.toLowerCase();
    if (m.includes('toolchoice') || m.includes('tool_choice') || m.includes('tool choice')) return 'tool-choice';
    if (m.includes('image') || m.includes('modality') || m.includes('vision') || m.includes('multimodal')) return 'image';
    return 'other';
  }

  async invoke(systemPrompt: string, userText: string, image: Buffer | null): Promise<TransportResult> {
    // Capability state for this call. A model that rejects a forced toolChoice, or that is
    // text-only, is adapted to once rather than failing the whole run - and the downgrade
    // is recorded, because a verdict reached without the screenshot is weaker evidence and
    // the report should say so.
    let forceTool = this.opts.supportsForcedToolChoice !== false;
    let useImage = this.opts.supportsImages !== false && image !== null && image.byteLength <= MAX_IMAGE_BYTES;
    const downgrades: Downgrades = { toolChoiceRelaxed: false, imageDropped: false };

    const buildMessages = (): Message[] => {
      const content: ContentBlock[] = [{ text: userText }];
      if (useImage && image) content.push({ image: { format: 'png', source: { bytes: new Uint8Array(image) } } });
      return [{ role: 'user', content }];
    };

    const started = Date.now();
    let attempts = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let lastIssues: string[] = [];
    let lastRaw: unknown = null;
    let messages = buildMessages();

    for (let repair = 0; repair <= this.opts.schemaRepairAttempts; repair += 1) {
      const input = this.buildInput(messages, systemPrompt, forceTool);

      let response: ConverseCommandOutput;
      try {
        response = await this.sendWithRetry(input, (n) => {
          attempts = n;
        });
      } catch (err) {
        // Adapt to a capability rejection exactly once per kind, then carry on.
        if (err instanceof FatalBedrockError) {
          const kind = this.classifyValidation(err.message);
          if (kind === 'tool-choice' && forceTool) {
            forceTool = false;
            downgrades.toolChoiceRelaxed = true;
            log.warn(
              `${this.opts.modelId} rejected a forced toolChoice; relaxing to toolChoice:any and retrying. ` +
                'Set triage.supportsForcedToolChoice=false in a11y/config.json to skip this probe.'
            );
            repair -= 1; // this attempt did not consume a repair budget
            continue;
          }
          if (kind === 'image' && useImage) {
            useImage = false;
            downgrades.imageDropped = true;
            messages = buildMessages();
            log.warn(
              `${this.opts.modelId} rejected the image block; retrying text-only. This model cannot judge ` +
                'visual rules from appearance, so the rubric will escalate them rather than dismiss them. ' +
                'Set triage.supportsImages=false in a11y/config.json to stop attaching images.'
            );
            repair -= 1;
            continue;
          }
        }
        throw err;
      }

      lastRaw = response;
      inputTokens += response.usage?.inputTokens ?? 0;
      outputTokens += response.usage?.outputTokens ?? 0;

      const blocks = response.output?.message?.content ?? [];
      const toolUse = blocks.find((b) => 'toolUse' in b && b.toolUse)?.toolUse;

      if (!toolUse) {
        lastIssues = ['model did not call record_verdict'];
        messages = [
          ...messages,
          { role: 'assistant', content: blocks.length ? blocks : [{ text: '(empty)' }] },
          { role: 'user', content: [{ text: 'You must call the record_verdict tool. Do not answer in prose. Call it now.' }] },
        ];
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
          downgrades,
        };
      }

      lastIssues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      messages = [
        ...messages,
        { role: 'assistant', content: blocks },
        {
          role: 'user',
          content: [
            {
              text:
                'Your record_verdict payload did not satisfy the schema. Fix exactly these problems and call ' +
                `record_verdict again:\n- ${lastIssues.join('\n- ')}`,
            },
          ],
        },
      ];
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
  // Already classified - pass it through rather than re-wrapping, which would erase the
  // FatalBedrockError type and with it the caller's ability to adapt to a capability
  // rejection.
  if (err instanceof FatalBedrockError) return err;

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
