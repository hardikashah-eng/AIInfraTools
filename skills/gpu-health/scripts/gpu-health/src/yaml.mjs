// A YAML subset, enough for Prometheus rule files, PrometheusRule objects and Kubernetes manifests: block maps and
// lists, scalars (plain ones may continue on deeper-indented lines), flow [..] and {..}, comments, | and > blocks, and
// multi-document streams (parseYamlDocs). Anchors and tags are not supported.
//
// It follows inference-ops' parser (inference-ops/src/cli.mjs) and is kept here so gpu-health stays self-contained:
// the gpu-health skill and fleetops ship this folder on its own.

function yamlScalar(s) {
  s = s.trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (s[0] === '"' && s.endsWith('"') && s.length > 1) { try { return JSON.parse(s); } catch { return s.slice(1, -1).replace(/\\"/g, '"'); } }
  if (s[0] === "'" && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replace(/''/g, "'");
  if (s[0] === '[' || s[0] === '{') { try { return yamlFlow(s); } catch { return s; } }
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) && !/^0\d/.test(s)) return Number(s);
  return s;
}

function yamlFlow(s) {
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const value = () => {
    ws();
    if (s[i] === '[') {
      i++; const a = [];
      for (ws(); s[i] !== ']'; ws()) { if (i >= s.length) throw new Error('unclosed ['); a.push(value()); ws(); if (s[i] === ',') i++; else if (s[i] !== ']') throw new Error(`YAML flow: expected , or ] in ${s}`); ws(); }
      i++; return a;
    }
    if (s[i] === '{') {
      i++; const m = {};
      for (ws(); s[i] !== '}'; ws()) {
        if (i >= s.length) throw new Error('unclosed {');
        const k = atom(true); ws();
        if (s[i] !== ':') throw new Error(`YAML flow: expected : in ${s}`);
        i++; m[k] = value(); ws();
        if (s[i] === ',') i++; else if (s[i] !== '}') throw new Error(`YAML flow: expected , or } in ${s}`);
        ws();
      }
      i++; return m;
    }
    return atom(false);
  };
  const atom = key => {
    ws();
    if (s[i] === '"' || s[i] === "'") {
      const qc = s[i]; let j = i + 1;
      while (j < s.length && !(s[j] === qc && s[j - 1] !== '\\')) j++;
      const raw = s.slice(i, j + 1); i = j + 1;
      return yamlScalar(raw);
    }
    let j = i;
    while (j < s.length && !(key ? /[:,}\]]/ : /[,}\]]/).test(s[j])) j++;
    const raw = s.slice(i, j); i = j;
    return key ? raw.trim() : yamlScalar(raw);
  };
  const v = value(); ws();
  if (i < s.length) throw new Error(`YAML flow: trailing text in ${s}`);
  return v;
}

// a quote opens a quoted scalar only where a scalar starts, so "GPU's memory # note" still loses its comment
// (exported with keyValue for fleetops' ClusterProof contracts, which map each key to its line)
export const stripComment = l => {
  let q = null;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) { if (c === q) q = null; } else if ((c === '"' || c === "'") && (i === 0 || /[\s:[{,-]/.test(l[i - 1]))) q = c;
    else if (c === '#' && (i === 0 || /\s/.test(l[i - 1]))) return l.slice(0, i);
  }
  return l;
};

// split "key: value" at the first ": " (or a trailing ":") outside quotes
export function keyValue(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if ((c === '"' || c === "'") && i === 0) q = c;
    else if (c === ':' && (i === s.length - 1 || s[i + 1] === ' ')) {
      let k = s.slice(0, i).trim();
      if ((k[0] === '"' || k[0] === "'") && k[k.length - 1] === k[0]) k = k.slice(1, -1);
      return [k, s.slice(i + 1).trim()];
    }
    else if (i === 0 && (c === '[' || c === '{')) return null;
  }
  return null;
}

export function parseYaml(text) {
  const raw = String(text).replace(/\t/g, '  ').split(/\r?\n/);
  const lines = [];
  for (let n = 0; n < raw.length; n++) {
    const l = raw[n];
    if (/^(---|\.\.\.)(\s.*)?$/.test(l)) continue;
    const body = stripComment(l);
    if (!body.trim()) continue;
    lines.push({ ind: body.search(/\S/), s: body.trim(), n });
  }
  let p = 0;
  const item = l => l.s === '-' || l.s.startsWith('- ');
  const block = (ind, style, n) => {
    // | or > : the following lines indented deeper than ind, from the raw text
    const out = []; let bi = null, last = n;
    for (let k = n + 1; k < raw.length; k++) {
      const l = raw[k];
      if (!l.trim()) { out.push(''); continue; }
      const li = l.search(/\S/);
      if (li <= ind) break;
      if (bi == null) bi = li;
      out.push(l.slice(bi)); last = k;
    }
    while (p < lines.length && lines[p].n <= last) p++;
    while (out.length && out[out.length - 1] === '') out.pop();
    return style[0] === '|' ? out.join('\n') + '\n' : out.join(' ') + '\n';
  };
  const valueAfter = (v, ind, n) => {
    if (/^[|>][-+]?$/.test(v)) { const b = block(ind, v, n); return v.endsWith('-') ? b.replace(/\n$/, '') : b; }
    if (v !== '') {
      // a plain or quoted scalar continues on lines indented deeper than its key
      while (p < lines.length && lines[p].ind > ind) { v += ' ' + lines[p].s; p++; }
      return yamlScalar(v);
    }
    if (p < lines.length && (lines[p].ind > ind || (lines[p].ind === ind && item(lines[p])))) return node(lines[p].ind);
    return null;
  };
  const node = ind => {
    if (item(lines[p])) {
      const a = [];
      while (p < lines.length && lines[p].ind === ind && item(lines[p])) {
        const { s, n } = lines[p];
        const rest = s.slice(1).trim();
        if (!rest) { p++; a.push(p < lines.length && lines[p].ind > ind ? node(lines[p].ind) : null); continue; }
        const kv = keyValue(rest);
        if (kv) {
          // "- key: v" opens a map whose keys sit at the column of "key"
          const col = ind + s.indexOf(rest);
          lines[p] = { ind: col, s: rest, n };
          a.push(node(col));
        } else { p++; a.push(valueAfter(rest, ind, n)); }
      }
      return a;
    }
    const m = {};
    while (p < lines.length && lines[p].ind === ind && !item(lines[p])) {
      const { s, n } = lines[p];
      const kv = keyValue(s);
      if (!kv) throw new Error(`YAML line ${n + 1}: expected "key: value", got "${s}"`);
      p++;
      m[kv[0]] = valueAfter(kv[1], ind, n);
    }
    return m;
  };
  if (!lines.length) return null;
  if (lines.length === 1 && !keyValue(lines[0].s) && !item(lines[0])) return yamlScalar(lines[0].s);
  const v = node(lines[0].ind);
  if (p < lines.length) throw new Error(`YAML line ${lines[p].n + 1}: unexpected indentation`);
  return v;
}

// a stream of documents separated by "---" lines; empty documents are dropped
export function parseYamlDocs(text) {
  const docs = []; let cur = [];
  for (const l of String(text).split(/\r?\n/)) {
    if (/^---(\s.*)?$/.test(l)) { docs.push(cur.join('\n')); cur = []; continue; }
    cur.push(l);
  }
  docs.push(cur.join('\n'));
  return docs.map(parseYaml).filter(d => d != null);
}
