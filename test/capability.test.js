/* Model capability downgrades, with a stub client instead of a real Bedrock call.
 *
 * Bedrock models differ on two features this pipeline depends on, and the docs do not
 * always say which: a FORCED toolChoice ({tool:{name}}), and image input. Amazon Ergo, for
 * instance, is text-only. Rather than failing a whole run on a capability rejection, the
 * transport adapts once per kind and records what it gave up - because a verdict reached
 * without the screenshot is weaker evidence and the pack has to say so.
 *
 * Asserts: each downgrade fires, both can fire in turn, declaring a capability up front
 * avoids the wasted probe call, and an UNRELATED ValidationException stays fatal rather
 * than being silently adapted to. */
const { BedrockTransport, FatalBedrockError } = require('../dist/a11y-triage/bedrock.js');

function fakeVerdict() {
  return { toolUse: { input: {
    verdict: 'CONFIRMED', confidence: 0.95, severity: 'serious', wcagCriteria: ['1.4.3'],
    rationale: 'A sufficiently long rationale string for the schema minimum length.',
    userImpact: 'Low-vision users cannot read this text.',
    proposedFix: { summary: 'Darken the text.', before: '<p>x</p>', after: '<p>y</p>', fileHint: '', tradeoffs: [] },
    effort: 'S', falsePositiveClass: '',
  }}};
}

async function run(label, rejections, opts) {
  const t = new BedrockTransport({ region: 'us-east-1', endpoint: null, modelId: 'amazon.ergo-1.0',
    guardrail: null, inference: { temperature: 0, topP: 1, maxTokens: 512 },
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 }, schemaRepairAttempts: 2, ...opts });
  const seen = [];
  let i = 0;
  t.client = { send: async (cmd) => {
    const input = cmd.input;
    seen.push({ toolChoice: Object.keys(input.toolConfig.toolChoice)[0],
                hasImage: input.messages[0].content.some(c => c.image) });
    const r = rejections[i++];
    if (r) { const e = new Error(r); e.name = 'ValidationException'; e.$metadata = { httpStatusCode: 400 }; throw e; }
    return { output: { message: { content: [fakeVerdict()] } }, usage: { inputTokens: 10, outputTokens: 5 } };
  }};
  const res = await t.invoke('sys', 'user text', Buffer.from('89504e470d0a1a0a','hex'));
  console.log(`  ${label}`);
  console.log(`    calls: ${seen.map(s => s.toolChoice + (s.hasImage ? '+img' : '')).join(' -> ')}`);
  console.log(`    downgrades: toolChoiceRelaxed=${res.downgrades.toolChoiceRelaxed} imageDropped=${res.downgrades.imageDropped}`);
  console.log(`    verdict: ${res.verdict.verdict}`);
  return { seen, res };
}

(async () => {
  const a = await run('model rejects forced toolChoice', ['ValidationException: toolChoice is not supported'], {});
  if (!(a.seen[0].toolChoice === 'tool' && a.seen[1].toolChoice === 'any' && a.res.downgrades.toolChoiceRelaxed)) throw new Error('toolChoice downgrade failed');

  const b = await run('text-only model rejects the image', ['ValidationException: this model does not support image input'], {});
  if (!(b.seen[0].hasImage && !b.seen[1].hasImage && b.res.downgrades.imageDropped)) throw new Error('image downgrade failed');

  const c = await run('both rejected in turn', ['ValidationException: toolChoice unsupported','ValidationException: image modality unsupported'], {});
  if (!(c.res.downgrades.toolChoiceRelaxed && c.res.downgrades.imageDropped)) throw new Error('combined downgrade failed');

  const d = await run('declared text-only up front (no wasted call)', [], { supportsImages: false });
  if (d.seen.length !== 1 || d.seen[0].hasImage) throw new Error('declared supportsImages=false still attached an image');

  const e = await run('declared no forced toolChoice up front', [], { supportsForcedToolChoice: false });
  if (e.seen[0].toolChoice !== 'any') throw new Error('declared supportsForcedToolChoice=false still forced the tool');

  // A non-capability ValidationException must still be fatal, not silently adapted to.
  try {
    await run('unrelated ValidationException stays fatal', ['ValidationException: maxTokens exceeds the model limit'], {});
    throw new Error('should have thrown');
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('maxTokens')) throw new Error('wrong error: ' + err.message);
    console.log('  unrelated ValidationException stays fatal\n    ok - propagated, not adapted to');
  }
  console.log('\nall downgrade paths correct');
})();
