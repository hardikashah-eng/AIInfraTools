// What a model call cost: list prices for hosted APIs, or GPU time for self-hosted models (see gpu.mjs).
//
// A price file: { asOf, currency, models: { "<model id or prefix>": { input, cacheRead, cacheWrite, output  ($ per
// million tokens), tier?: 'large'|'medium'|'small', downshift?: "<cheaper model to try for small routing calls>" } } }
// Keys match a model id exactly, or as a prefix ("claude-sonnet-4-5" matches "claude-sonnet-4-5-20250929").
//
// The defaults are list prices from LiteLLM's model price list, kept current by a weekly job
// (scripts/refresh-prices.mjs, .github/workflows/refresh.yml) and stored in prices.json. List prices aren't what
// everyone pays; pass --prices with yours. Calls whose model isn't priced are reported as unpriced, and a cost the
// harness recorded itself (Claude Code's costUSD, OpenInference llm.cost.total, Langfuse cost) wins, except in relative
// units, which price every call from its tokens.
import fs from 'node:fs';
export const DEFAULT_PRICES = JSON.parse(fs.readFileSync(new URL('./prices.json', import.meta.url), 'utf8'));

// Relative units, when real prices aren't known or don't matter (comparing harnesses on the same footing): every model at
// 1 per million fresh input tokens, cache reads 0.1, cache writes 1.25, output 5 — the usual shape of API price lists.
export const RELATIVE = { relative: true, source: 'relative units (1 = a million fresh input tokens)', models: {} };
const RELATIVE_ENTRY = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 };

// Routing prefixes in front of a model id, stripped one after another until none is left:
//   a provider or gateway route   "anthropic/", "openai/", "gemini/", "vertex_ai/", "bedrock/", LiteLLM's
//                                 "bedrock/converse/" and "bedrock/invoke/", and Bedrock's "anthropic." / "openai."
//   a Bedrock inference profile   the geography before "anthropic.": "us.", "eu.", "apac.", "us-gov.", "jp.", "au.",
//                                 "global." (any short label, so a geography Bedrock adds later is read too)
// so "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0" is priced as "claude-sonnet-4-5".
const ROUTE = /^(?:bedrock\/(?:converse|invoke)\/|(?:anthropic|openai|gemini|bedrock|vertex_ai)[./:]|[a-z]{2,6}(?:-[a-z]{2,4})?\.(?=anthropic\.))/;
function bareModel(model) {
  let m = String(model).toLowerCase();
  for (let i = 0; i < 5; i++) { const s = m.replace(ROUTE, ''); if (s === m) break; m = s; }
  return m;
}

export function priceTable(prices = DEFAULT_PRICES) {
  if (prices === 'relative' || (prices && prices.relative)) return { find: m => (m ? { key: '*', ...RELATIVE_ENTRY } : null), source: RELATIVE.source, asOf: null, currency: 'units', relative: true };
  const models = (prices && prices.models) || {};
  const keys = Object.keys(models).sort((a, b) => b.length - a.length);
  const find = model => {
    if (!model) return null;
    // exact, or a prefix that ends where the id's next part starts ("gpt-5" prices "gpt-5-codex", not "gpt-5.5");
    // the id as written first, so a price file keyed by the full id ("eu.anthropic.…") keeps its own price
    const hit = m => keys.find(x => m === x.toLowerCase()) || keys.find(x => m.startsWith(x.toLowerCase()) && /^[-@:_]/.test(m.slice(x.length)));
    const k = hit(String(model).toLowerCase()) || hit(bareModel(model));
    return k ? { key: k, ...models[k] } : null;
  };
  return { find, source: prices === DEFAULT_PRICES ? `list prices as of ${DEFAULT_PRICES.asOf} (pass --prices for yours)` : (prices.source || 'price file'), asOf: prices.asOf, currency: prices.currency || 'USD' };
}

// $ per token for one call: { in, read, write, out, source } or null when unpriced.
const PER_M = 1e6;
export function perToken(entry, source) {
  if (!entry || entry.input == null) return null;
  const inP = entry.input / PER_M;
  return { in: inP, read: (entry.cacheRead ?? entry.input) / PER_M, write: (entry.cacheWrite ?? entry.input) / PER_M, out: (entry.output ?? entry.input) / PER_M, source };
}
export const costWith = (c, p) => (p ? Math.max(0, (c.input || 0) - (c.cacheRead || 0) - (c.cacheWrite || 0)) * p.in + (c.cacheRead || 0) * p.read + (c.cacheWrite || 0) * p.write + (c.output || 0) * p.out : null);

// A cost the harness recorded but no price list: spread it over the call's tokens with typical ratios
// (cache read 0.1×, cache write 1.25×, output 5× input) so the waste checks can still price their parts.
export function fromRecordedCost(c) {
  const units = Math.max(0, (c.input || 0) - (c.cacheRead || 0) - (c.cacheWrite || 0)) + 0.1 * (c.cacheRead || 0) + 1.25 * (c.cacheWrite || 0) + 5 * (c.output || 0);
  if (!(units > 0) || !(c.costUSD >= 0)) return null;
  const u = c.costUSD / units;
  return { in: u, read: 0.1 * u, write: 1.25 * u, out: 5 * u, source: 'harness-recorded cost' };
}

export function priceCalls(calls, table, gpuPrices = new Map()) {
  for (const c of calls) {
    const g = gpuPrices.get(c);
    const listed = table.find(c.model);
    let p = g || null;
    // a recorded cost is in dollars: relative units leave it out, or one call's dollars would add to the others' units
    const recorded = table.relative ? null : c.costUSD;
    if (!p && recorded != null) { const lp = perToken(listed, table.source); const lc = costWith(c, lp); p = lp && lc > 0 ? scale(lp, recorded / lc, 'harness-recorded cost') : fromRecordedCost(c); }
    if (!p) p = perToken(listed, table.source);
    c.price = p; c.cost = p ? (g && g.total != null ? g.total : recorded ?? costWith(c, p)) : null;
    c.tier = listed && listed.tier; c.downshift = listed && listed.downshift;
    // the cheaper model's prices, for the model-tier check (not written out)
    if (c.downshift) Object.defineProperty(c, 'cheaper', { value: perToken(table.find(c.downshift), table.source), enumerable: false, configurable: true });
  }
  return calls;
}
const scale = (p, k, source) => ({ in: p.in * k, read: p.read * k, write: p.write * k, out: p.out * k, source });
