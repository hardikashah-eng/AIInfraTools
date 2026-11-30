#!/usr/bin/env node
// Keep harness-ledger's example prices current: read LiteLLM's model price list (the one most gateways and SDKs use,
// MIT-licensed, updated as providers announce models) and rewrite harness-ledger/src/prices.json.
//
//   node scripts/refresh-prices.mjs                 what would change (nothing written)
//   node scripts/refresh-prices.mjs --write         rewrite prices.json
//   node scripts/refresh-prices.mjs --source FILE   a local copy instead of the URL; --json for a machine-readable diff
//
// Kept: Anthropic, OpenAI and Google Gemini chat models (one entry per model, not per dated snapshot: a key prices
// every id it prefixes, so "claude-opus-4-5" prices "claude-opus-4-5-20251101"). Prices are $ per million tokens; a
// model without a cache price pays its input price for cached tokens. Models that disappear from the source stay, so
// old logs keep their prices. tier and downshift (the cheaper model to try for small calls) follow each family's
// naming: Opus/Mythos/Fable → Sonnet → Haiku, gpt-X → gpt-X-mini → gpt-X-nano, Gemini Pro → Flash → Flash-Lite.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRICES_FILE = path.join(ROOT, 'harness-ledger', 'src', 'prices.json');
const PROVIDERS = new Set(['anthropic', 'openai', 'gemini']);
const FAMILY = /^(claude-|gpt-\d|o\d+(-|$)|gemini-)/;
// dated snapshots and aliases of a model priced by its base key
const SNAPSHOT = /-(\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$|-(latest|chat-latest|exp(-\d+)?)$/;
// not text chat a harness makes: speech, search, robotics, computer use, realtime, images, and Gemma served by Google
const SPECIAL = /(tts|audio|realtime|transcribe|search|robotics|computer-use|image|embedding|gemma)/;
const r6 = x => Math.round(x * 1e6 * 1e4) / 1e4;

export function tierOf(id) {
  if (/^claude-(opus|mythos|fable)/.test(id) || /^gemini-[\d.]+-pro/.test(id)) return 'large';
  if (/^claude-sonnet/.test(id) || /^gemini-[\d.]+-flash(?!-lite)/.test(id)) return 'medium';
  if (/^claude-haiku/.test(id) || /^gemini-[\d.]+-flash-lite/.test(id)) return 'small';
  if (/^gpt-.*-nano/.test(id)) return 'small';
  if (/^gpt-.*-mini|^o\d-mini/.test(id)) return 'medium';
  if (/^(gpt-|o\d)/.test(id)) return 'large';
  return undefined;
}
// the next tier down in the same family and generation, when the source has it
function downshiftOf(id, ids) {
  const has = x => (ids.has(x) ? x : undefined);
  let m;
  if ((m = id.match(/^claude-(opus|mythos|fable)-(.+)$/))) return has(`claude-sonnet-${m[2]}`);
  if ((m = id.match(/^claude-sonnet-(.+)$/))) return has(`claude-haiku-${m[1]}`);
  if ((m = id.match(/^(gpt-[\d.]+)-mini$/))) return has(`${m[1]}-nano`);
  if ((m = id.match(/^(gpt-[\d.]+)$/))) return has(`${m[1]}-mini`);
  if ((m = id.match(/^gemini-([\d.]+)-pro(.*)$/))) return has(`gemini-${m[1]}-flash${m[2]}`);
  if ((m = id.match(/^gemini-([\d.]+)-flash(?!-lite)(.*)$/))) return has(`gemini-${m[1]}-flash-lite${m[2]}`);
  return undefined;
}

export function fromLiteLLM(db, { today = new Date().toISOString().slice(0, 10), previous = null } = {}) {
  const rows = {};
  for (const [k, e] of Object.entries(db)) {
    if (!e || typeof e !== 'object' || !PROVIDERS.has(e.litellm_provider) || e.mode !== 'chat') continue;
    const id = k.replace(/^(gemini|openai|anthropic)\//, '');
    if (!FAMILY.test(id) || SNAPSHOT.test(id) || SPECIAL.test(id) || !(e.input_cost_per_token > 0) || !(e.output_cost_per_token > 0)) continue;
    const input = r6(e.input_cost_per_token);
    rows[id] = { input, cacheRead: e.cache_read_input_token_cost != null ? r6(e.cache_read_input_token_cost) : input, cacheWrite: e.cache_creation_input_token_cost != null ? r6(e.cache_creation_input_token_cost) : input, output: r6(e.output_cost_per_token) };
  }
  const ids = new Set(Object.keys(rows));
  for (const id of ids) { const t = tierOf(id), d = downshiftOf(id, ids); if (t) rows[id].tier = t; if (d) rows[id].downshift = d; }
  // models the source no longer lists keep their last price: old logs still name them
  const kept = [];
  for (const [id, e] of Object.entries((previous && previous.models) || {})) if (!rows[id]) { rows[id] = e; kept.push(id); }
  const models = Object.fromEntries(Object.keys(rows).sort().map(k => [k, rows[k]]));
  return { asOf: today, currency: 'USD', source: SOURCE,
    note: 'List prices from LiteLLM\'s model price list (refreshed weekly by .github/workflows/refresh.yml; 5-minute cache writes for Anthropic). Pass --prices with your own negotiated prices.', models, kept };
}

export function diffPrices(a, b) {
  const A = (a && a.models) || {}, B = b.models, added = [], changed = [], same = [];
  for (const [k, v] of Object.entries(B)) {
    if (!A[k]) { added.push(k); continue; }
    const d = ['input', 'cacheRead', 'cacheWrite', 'output', 'tier', 'downshift'].filter(f => A[k][f] !== v[f]);
    (d.length ? changed : same).push(d.length ? { model: k, fields: d.map(f => `${f} ${A[k][f] ?? '–'} → ${v[f] ?? '–'}`) } : k);
  }
  return { added, changed, kept: b.kept || [], unchanged: same.length };
}

export function diffMarkdown(d, asOf) {
  const L = [`Prices as of ${asOf}: ${d.added.length} new model${d.added.length === 1 ? '' : 's'}, ${d.changed.length} changed, ${d.unchanged} unchanged${d.kept.length ? `, ${d.kept.length} kept (no longer listed upstream)` : ''}.`];
  if (d.added.length) L.push('', '**New:** ' + d.added.map(x => `\`${x}\``).join(', '));
  if (d.changed.length) L.push('', '**Changed:**', ...d.changed.map(c => `- \`${c.model}\`: ${c.fields.join('; ')}`));
  if (d.kept.length) L.push('', '**Kept from before:** ' + d.kept.map(x => `\`${x}\``).join(', '));
  return L.join('\n') + '\n';
}

async function main(argv) {
  const arg = k => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const src = arg('source') || SOURCE;
  const db = /^https?:/.test(src) ? await (await fetch(src)).json() : JSON.parse(fs.readFileSync(src, 'utf8'));
  const previous = fs.existsSync(PRICES_FILE) ? JSON.parse(fs.readFileSync(PRICES_FILE, 'utf8')) : null;
  const next = fromLiteLLM(db, { previous, today: arg('today') });
  const d = diffPrices(previous, next);
  const { kept, ...file } = next; void kept;
  // only the date moved: leave the file alone, so a quiet week opens no pull request
  const changed = d.added.length || d.changed.length;
  if (argv.includes('--write') && changed) fs.writeFileSync(arg('out') || PRICES_FILE, JSON.stringify(file, null, 1) + '\n');
  process.stdout.write(argv.includes('--json') ? JSON.stringify({ changed: !!changed, ...d }, null, 1) + '\n' : diffMarkdown(d, next.asOf));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { process.stderr.write(`refresh-prices: ${e.message}\n`); process.exitCode = 1; });
