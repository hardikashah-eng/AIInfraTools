#!/usr/bin/env node
// Runs the skew-corrector service.
//
//   node tools/skew-corrector.mjs --port 4318 --downstream http://tempo:4318/v1/traces
//        [--ref-site onprem] [--site-key site] [--resolve-ms 30000] [--sample-ttl-ms 900000]
//        [--known offsets.json] [--header 'X-Scope-OrgID: tracing']…
//
// Every option also reads from the environment: SKEW_PORT, SKEW_DOWNSTREAM, SKEW_REF_SITE, SKEW_SITE_KEY,
// SKEW_RESOLVE_MS, SKEW_SAMPLE_TTL_MS, SKEW_KNOWN (path), SKEW_HEADERS ("Name: value; Name2: value2").
// A flag wins over its variable. Exit code 2 is a usage error (unknown flag, missing value, bad number).
import { parseArgs } from 'node:util';
import { startServer } from '../src/service.mjs';
import { knownOffsets } from '../src/skew.mjs';
import { readJson } from '../src/read-json.mjs';

const usage = 'Usage: skew-corrector.mjs [--port 4318] [--downstream URL] [--ref-site onprem] [--site-key site]\n' +
  '                         [--resolve-ms 30000] [--sample-ttl-ms 900000] [--known offsets.json] [--header "Name: value"]…\n';
const die = msg => { process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n'); process.exit(2); };
// node:util's parser: `--port=4319` and `--port 4319` both work, an unknown flag or a stray argument is an error
// instead of being skipped, and `--header` may repeat.
let opt;
try {
  ({ values: opt } = parseArgs({ args: process.argv.slice(2), options: {
    port: { type: 'string' }, downstream: { type: 'string' }, 'ref-site': { type: 'string' }, 'site-key': { type: 'string' },
    'resolve-ms': { type: 'string' }, 'sample-ttl-ms': { type: 'string' }, known: { type: 'string' },
    header: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' },
  } }));
} catch (e) { die(`${e.message}\n${usage}`); }
if (opt.help) { process.stdout.write(usage); process.exit(0); }
const env = process.env;
const pick = (k, e, d) => opt[k] != null ? opt[k] : env[e] != null ? env[e] : d;
// A bad number used to reach the server as NaN: listen(NaN) throws, and setInterval(NaN) re-solves every millisecond
// (Node sets a NaN delay to 1 ms).
const num = (k, e, d, ok, what) => {
  const raw = pick(k, e, d), v = typeof raw === 'number' ? raw : String(raw).trim() === '' ? NaN : Number(raw);
  if (!ok(v)) die(`--${k} (or ${e}) must be ${what} (got "${raw}")\n${usage}`);
  return v;
};
const hdrs = {};
for (const h of (opt.header || []).concat((env.SKEW_HEADERS || '').split(';').filter(Boolean))) { const i = h.indexOf(':'); if (i > 0) hdrs[h.slice(0, i).trim()] = h.slice(i + 1).trim(); }
const knownPath = pick('known', 'SKEW_KNOWN', '');
// An unreadable offsets file is a usage error (exit 2), not a stack trace.
let known = {};
if (knownPath) try { known = knownOffsets(readJson(knownPath), knownPath); } catch (e) { die(`--known (or SKEW_KNOWN): ${e.message}\n${usage}`); }
const cfg = {
  // 0 asks the OS for a free port; the startup line prints the one it got
  port: num('port', 'SKEW_PORT', 4318, v => Number.isInteger(v) && v >= 0 && v <= 65535, 'a TCP port, 0 to 65535'),
  downstream: pick('downstream', 'SKEW_DOWNSTREAM', ''),
  refSite: pick('ref-site', 'SKEW_REF_SITE', 'onprem'),
  siteKey: pick('site-key', 'SKEW_SITE_KEY', 'site'),
  // setInterval's ceiling is 2^31-1 ms (Node docs, timers): a larger delay is set to 1 ms, the same busy loop as NaN
  resolveMs: num('resolve-ms', 'SKEW_RESOLVE_MS', 30000, v => Number.isFinite(v) && v >= 1 && v <= 2147483647, 'milliseconds, 1 to 2147483647'),
  sampleTtlMs: num('sample-ttl-ms', 'SKEW_SAMPLE_TTL_MS', 900000, v => Number.isFinite(v) && v >= 1, 'milliseconds, 1 or more'),
  known,
  headers: hdrs,
};
if (!cfg.downstream) console.error('No --downstream set: spans are corrected and dropped (useful for watching /offsets only).');
const { server } = startServer(cfg);
server.listen(cfg.port, () => console.error(`skew-corrector on :${server.address().port} → ${cfg.downstream || '(no downstream)'}; reference site "${cfg.refSite}"`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
