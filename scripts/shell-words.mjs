#!/usr/bin/env node
// Split a string into words the way a shell would for quoting only: single and double quotes group, a backslash
// escapes the next character, a backslash before a line break joins the two lines (outside single quotes, as a shell
// does, so a command copied with `\` continuations into a YAML `args: |` block splits as it would in a terminal), and
// nothing is expanded (no variables, command substitution or globbing). Prints the words NUL-separated, for
// `mapfile -d ''` in the GitHub Action (action.yml).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function shellWords(s) {
  const out = []; let cur = '', has = false, q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") { if (ch === "'") q = null; else cur += ch; continue; }
    if (ch === '\\' && s[i + 1] === '\n') { i++; continue; } // line continuation: both characters go, no word starts
    if (ch === '\\' && i + 1 < s.length && (q !== '"' || '"\\$`'.includes(s[i + 1]))) { cur += s[++i]; has = true; continue; }
    if (q === '"') { if (ch === '"') q = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has) { out.push(cur); cur = ''; has = false; } continue; }
    cur += ch; has = true;
  }
  if (q) throw new Error(`unclosed ${q} quote`);
  if (has) out.push(cur);
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(shellWords(process.argv[2] || '').map(w => w + '\0').join('')); } catch (e) { process.stderr.write(`shell-words: ${e.message}\n`); process.exit(2); }
}
