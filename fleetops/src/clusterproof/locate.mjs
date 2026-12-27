// Where each value of a contract file sits: a map from a path ("terms[2].target") to its 1-based line, and every key
// written twice in one map. The YAML and JSON parsers keep the last of two equal keys without a word, and a validator
// that only sees the parsed object can say what is wrong but not where; this pass reads the text once more for both.
//
// The YAML walk follows the subset gpu-health/src/yaml.mjs parses (block maps and lists, "- key: v" items, scalars that
// continue on deeper lines, | and > blocks, flow [..] and {..} on one line, comments). It never decides what a value
// is: parseYaml does that, and reports the syntax errors.
import { stripComment, keyValue } from '../../../gpu-health/src/yaml.mjs';

// ["terms", 2, "target"] → "terms[2].target"
export const pathText = p => p.reduce((s, k) => (typeof k === 'number' ? `${s}[${k}]` : s ? `${s}.${k}` : String(k)), '');

const isItem = s => s === '-' || s.startsWith('- ');

export function yamlLines(text) {
  const raw = String(text).replace(/\t/g, '  ').split(/\r?\n/);
  const lines = new Map(), duplicates = [];
  const stack = [];
  let pending = null, skip = null;
  const frame = (ind, path, s) => ({ ind, path, type: isItem(s) ? 'seq' : 'map', keys: new Map(), idx: -1 });
  for (let n = 0; n < raw.length; n++) {
    if (/^(---|\.\.\.)(\s.*)?$/.test(raw[n])) { stack.length = 0; pending = null; skip = null; continue; }
    const body = stripComment(raw[n]);
    if (!body.trim()) continue;
    const ind = body.search(/\S/);
    let s = body.trim();
    if (!lines.has('')) lines.set('', n + 1);              // the document: where a missing top-level field is reported
    // the rest of a block scalar, or a plain scalar continued on deeper lines
    if (skip != null) { if (ind > skip) continue; skip = null; }
    // a key with no value on its line: its value opens here (a list may sit at the key's own column)
    if (pending) { if (ind > pending.ind || (ind === pending.ind && isItem(s))) stack.push(frame(ind, pending.path, s)); pending = null; }
    while (stack.length) {
      const t = stack[stack.length - 1];
      if (t.ind > ind || (t.ind === ind && t.type === 'seq' && !isItem(s))) stack.pop(); else break;
    }
    if (!stack.length) stack.push(frame(ind, [], s));
    let f = stack[stack.length - 1], col = ind;
    if (isItem(s)) {
      if (f.type !== 'seq') continue;                       // parseYaml reports the indentation
      f.idx++;
      const p = [...f.path, f.idx];
      lines.set(pathText(p), n + 1);
      const rest = s.slice(1).trim();
      if (!rest) { pending = { ind, path: p }; continue; }
      if (!keyValue(rest)) { skip = ind; continue; }
      // "- key: v" opens a map whose keys sit at the column of "key"
      col = ind + s.indexOf(rest);
      stack.push({ ind: col, path: p, type: 'map', keys: new Map(), idx: -1 });
      f = stack[stack.length - 1]; s = rest;
    }
    if (f.type !== 'map') continue;
    const kv = keyValue(s);
    if (!kv) continue;
    const [k, v] = kv, p = [...f.path, k], at = pathText(p);
    if (f.keys.has(k)) duplicates.push({ path: at, line: n + 1, first: f.keys.get(k) });
    else { f.keys.set(k, n + 1); lines.set(at, n + 1); }
    if (v === '') pending = { ind: col, path: p }; else skip = col;
  }
  return { lines, duplicates };
}

// JSON: a small scanner over text JSON.parse has already accepted, so it only tracks lines and keys
export function jsonLines(text) {
  const t = String(text), lines = new Map(), duplicates = [];
  let i = 0, line = 1;
  const ws = () => { while (i < t.length && /\s/.test(t[i])) { if (t[i] === '\n') line++; i++; } };
  const str = () => { const s = i; i++; while (i < t.length && t[i] !== '"') i += t[i] === '\\' ? 2 : 1; i++; return JSON.parse(t.slice(s, i)); };
  const value = p => {
    ws();
    if (!lines.has(pathText(p))) lines.set(pathText(p), line);
    if (t[i] === '{') {
      i++; const keys = new Map();
      for (ws(); t[i] !== '}'; ws()) {
        const at = line, k = str(); ws(); i++;              // the ':'
        const q = [...p, k];
        if (keys.has(k)) duplicates.push({ path: pathText(q), line: at, first: keys.get(k) });
        else { keys.set(k, at); lines.set(pathText(q), at); }
        value(q); ws();
        if (t[i] === ',') i++;
      }
      i++; return;
    }
    if (t[i] === '[') {
      i++; let n = 0;
      for (ws(); t[i] !== ']'; ws()) { value([...p, n++]); ws(); if (t[i] === ',') i++; }
      i++; return;
    }
    if (t[i] === '"') { str(); return; }
    while (i < t.length && !/[\s,\]}]/.test(t[i])) i++;
  };
  value([]);
  return { lines, duplicates };
}

// the line of a path, or of its nearest parent that has one (a missing field is reported at its parent)
export function lineOf(lines, path) {
  for (let p = path.slice(); ; p.pop()) {
    const n = lines.get(pathText(p));
    if (n != null) return n;
    if (!p.length) return null;
  }
}
