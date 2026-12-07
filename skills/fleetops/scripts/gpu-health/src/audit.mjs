// A tamper-evident audit log: audit.jsonl, one JSON object per line, each line chained to everything before it.
//
//   prev  the previous line's hash when that line is chained; otherwise (the first line of a new log, or the first
//         line after lines written by an older version) the SHA-256 of every byte before this line
//   hash  SHA-256 of prev + "\n" + the line's canonical JSON without its hash (keys sorted)
//   seq   the line's position in the file, from 1
//
// Changing, removing or reordering a line breaks every hash after it, and `gpu-health audit verify` says where. Lines
// written before the chain existed are kept and covered by the first chained line's prev. Truncating the end of the
// log leaves a shorter valid chain, so keep the head (the last hash) somewhere else, in a ticket or an evidence pack,
// and check it later with `audit verify --head HASH`.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const canonical = v => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
export const hashOf = (prev, entry) => sha(`${prev}\n${canonical(Object.assign({}, entry, { hash: undefined }))}`);

// one writer at a time: the CLI, the approval server and the fleetops agent may share a state directory
function locked(file, fn) {
  const lock = file + '.lock';
  const until = Date.now() + 5000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) { fs.rmdirSync(lock); continue; } } catch { continue; } // a writer that died
      if (Date.now() > until) throw new Error(`audit log is locked (${lock}): another writer is stuck; remove the directory if none is running`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try { return fn(); } finally { fs.rmdirSync(lock); }
}

// the chain's link for the next line: the last line's hash (read from the file's end), or the digest of everything so
// far when the last line is not chained
function tail(file) {
  if (!fs.existsSync(file)) return { prev: sha(''), seq: 1 };
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  let end = '';
  try { const n = Math.min(size, 65536), b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, size - n); end = b.toString('utf8'); } finally { fs.closeSync(fd); }
  const last = end.split('\n').reverse().find(l => l.trim());
  let parsed = null;
  try { parsed = last ? JSON.parse(last) : null; } catch { parsed = null; }
  if (parsed && typeof parsed.hash === 'string' && Number.isInteger(parsed.seq)) return { prev: parsed.hash, seq: parsed.seq + 1 };
  const buf = fs.readFileSync(file);
  return { prev: sha(buf), seq: buf.toString('utf8').split('\n').filter(l => l.trim()).length + 1 };
}

export function append(file, entry) {
  return locked(file, () => {
    // a line cut mid-write stays as it is (verify reports it); the new line starts on its own
    if (fs.existsSync(file) && fs.statSync(file).size) { const fd = fs.openSync(file, 'r'), b = Buffer.alloc(1); try { fs.readSync(fd, b, 0, 1, fs.statSync(file).size - 1); } finally { fs.closeSync(fd); } if (b[0] !== 10) fs.appendFileSync(file, '\n'); }
    const { prev, seq } = tail(file);
    const e = Object.assign({}, entry, { seq, prev });
    e.hash = hashOf(prev, e);
    fs.appendFileSync(file, canonical(e) + '\n');
    return e;
  });
}

export function verify(file, { head = null } = {}) {
  const problems = [];
  if (!fs.existsSync(file)) return { kind: 'aiinfra.gpu-health.audit-verify', ok: !head, lines: 0, chained: 0, legacy: 0, head: null, problems: head ? [`no audit log at ${file}`] : [] };
  const buf = fs.readFileSync(file), text = buf.toString('utf8');
  let offset = 0, lineNo = 0, chained = 0, legacy = 0, lastHash = null, prevLineHash = null, sawHead = false, seqExpected = 1;
  for (const raw of text.split('\n')) {
    const lineBytes = Buffer.byteLength(raw + '\n');
    if (!raw.trim()) { offset += lineBytes; continue; }
    lineNo++;
    let e;
    try { e = JSON.parse(raw); } catch { problems.push(`line ${lineNo} is not JSON`); prevLineHash = null; offset += lineBytes; seqExpected = lineNo + 1; continue; }
    if (typeof e.hash !== 'string') { legacy++; prevLineHash = null; offset += lineBytes; seqExpected = lineNo + 1; continue; }
    chained++;
    const expectPrev = prevLineHash ?? sha(buf.subarray(0, offset));
    if (e.prev !== expectPrev) problems.push(`line ${lineNo} (${e.event || '?'} ${e.id || ''}): its prev does not match ${prevLineHash ? 'the line before it' : 'the content before it'}: a line before it was changed, removed or inserted`);
    if (hashOf(e.prev, e) !== e.hash) problems.push(`line ${lineNo} (${e.event || '?'} ${e.id || ''}): its content does not match its hash: the line was edited`);
    if (e.seq !== seqExpected) problems.push(`line ${lineNo}: seq ${e.seq}, expected ${seqExpected}: lines were removed or reordered`);
    if (head && e.hash === head) sawHead = true;
    prevLineHash = e.hash; lastHash = e.hash; seqExpected++;
    offset += lineBytes;
  }
  if (!text.endsWith('\n') && text.length) problems.push('the last line has no line end: the log was cut mid-write');
  if (head && !sawHead) problems.push(`the head ${head.slice(0, 12)}… recorded earlier is not in the chain: the log was truncated or rewritten after it`);
  return { kind: 'aiinfra.gpu-health.audit-verify', ok: problems.length === 0, lines: lineNo, chained, legacy, head: lastHash, headSeen: head ? sawHead : undefined, problems };
}

// the entries in a time window, with the chain's head, for an evidence pack or an auditor
export function exportLog(file, { from = null, to = null } = {}) {
  const entries = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  return entries.filter(e => (from == null || e.t >= from) && (to == null || e.t <= to));
}
