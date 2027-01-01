// Published list prices, USD per million tokens, and what a run's tokens cost. Each row says where and when it was read.
// A model that is not listed has no price, and the runner refuses to start it: a guessed price would make the cap a lie.
export const PRICES = {
  'claude-opus-5-6': { input: 4, write: 5, read: 0.20, output: 20, source: 'platform.claude.com/docs/en/about-claude/pricing', read_on: '2026-12-31' },
  'claude-sonnet-5-6': { input: 2, write: 2.5, read: 0.10, output: 10, source: 'platform.claude.com/docs/en/about-claude/pricing', read_on: '2026-12-31' },
  'claude-fable-5-2': { input: 8, write: 10, read: 0.20, output: 40, source: 'platform.claude.com/docs/en/about-claude/pricing', read_on: '2026-12-31' },
  'gpt-6.3-astra': { input: 8, write: 10, read: 0.40, output: 40, source: 'developers.openai.com/api/docs/pricing (copy of 2026-12-16; prompts up to 272K tokens)', read_on: '2026-12-31' },
  'gpt-6.2-sol': { input: 2, write: 2.5, read: 0.10, output: 10, source: 'developers.openai.com/api/docs/pricing (copy of 2026-12-16)', read_on: '2026-12-31' },
  // cache writes are billed at 1.25x input from 2027-01-12; that later, higher price is used here
  'gemini-4-neon': { input: 3, write: 3.75, read: 0.15, output: 15, source: 'aistudio.google.com/docs/pricing', read_on: '2026-12-31' },
  'gemini-4-carbon': { input: 4, write: 5, read: 0.20, output: 20, source: 'aistudio.google.com/docs/pricing', read_on: '2026-12-31' },
};
export const ZERO = { input: 0, write: 0, read: 0, output: 0, requests: 0 };
export const add = (a, b) => Object.fromEntries(Object.keys(ZERO).map(k => [k, (a[k] || 0) + (b[k] || 0)]));
export function cost(model, u) {
  const p = PRICES[model];
  if (!p) throw new Error(`no published price for "${model}" in src/pricing.mjs (listed: ${Object.keys(PRICES).join(', ')})`);
  return (u.input * p.input + u.write * p.write + u.read * p.read + u.output * p.output) / 1e6;
}
// The three providers' usage reports as { input (uncached), write, read, output }. Output includes thinking.
export function usage(provider, x) {
  if (!x) return null;
  if (provider === 'anthropic') return { input: x.input_tokens || 0, write: x.cache_creation_input_tokens || 0, read: x.cache_read_input_tokens || 0, output: x.output_tokens || 0 };
  if (provider === 'openai') { const d = x.input_tokens_details || {}, read = d.cached_tokens || 0, write = d.cache_write_tokens || 0; return { input: Math.max(0, (x.input_tokens || 0) - read - write), write, read, output: x.output_tokens || 0 }; }
  const read = x.cachedContentTokenCount || 0; return { input: Math.max(0, (x.promptTokenCount || 0) + (x.toolUsePromptTokenCount || 0) - read), write: 0, read, output: (x.candidatesTokenCount || 0) + (x.thoughtsTokenCount || 0) };
}
