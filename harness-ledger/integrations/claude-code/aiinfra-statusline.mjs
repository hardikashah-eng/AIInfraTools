#!/usr/bin/env node
// A Claude Code status line: the session's prompt-cache hit rate and what went to waste so far, always in view.
//   cache 84% · re-sent 1.2M · ~$0.80 avoidable
// Claude Code runs it with the session as JSON on stdin (transcript_path among it); the result is cached by the
// transcript's size so a refresh doesn't re-read an unchanged session. Settings: aiinfra-hook.mjs --print-settings
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, stateDir } from './aiinfra-hook.mjs';

const n = v => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(Math.round(v)));
export function line(A) {
  if (!A) return 'cache –';
  const resent = A.missed.tokens + A.expired.tokens, parts = [`cache ${A.hit == null ? '–' : Math.round(100 * A.hit) + '%'}`];
  if (resent >= 1000) parts.push(`re-sent ${n(resent)}`);
  if (A.bloat.tokens >= 1000) parts.push(`tool output +${n(A.bloat.tokens)}`);
  if (A.avoidableCost >= 0.01) parts.push(`~$${A.avoidableCost.toFixed(2)} avoidable`);
  return parts.join(' · ');
}
export function statusFor(input, { dir = stateDir() } = {}) {
  const tp = input.transcript_path && input.transcript_path.replace(/^~(?=\/)/, os.homedir());
  if (!tp || !fs.existsSync(tp)) return 'cache –';
  const size = fs.statSync(tp).size, f = path.join(dir, 'statusline', `${path.basename(tp)}.json`);
  try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); if (c.size === size) return c.line; } catch { /* first look */ }
  const out = line(analyze(tp));
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ size, line: out })); } catch { /* read-only home: still print */ }
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let raw = ''; process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { raw += c; });
  process.stdin.on('end', () => { try { process.stdout.write(statusFor(JSON.parse(raw || '{}')) + '\n'); } catch { process.stdout.write('cache –\n'); } });
}
