// A small .xlsx reader: the workbook's sheets as rows of { header: value }, from the first row's headers. Enough for
// reports written by pandas or openpyxl (TraceLens): shared and inline strings, numbers and booleans. No formulas are
// evaluated (their cached value is read), and no styles or dates are interpreted.
import zlib from 'node:zlib';

// The files of a zip archive, by name (stored or deflated entries; the central directory gives the sizes)
export function unzip(buf) {
  const files = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip archive (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), raw = buf.subarray(data, data + csize);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, zlib.inflateRawSync(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const texts = xml => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)].map(m => unescape(m[1] || '')).join('');
const colIndex = ref => { let n = 0; for (const c of ref.replace(/\d+$/, '')) n = n * 26 + (c.charCodeAt(0) - 64); return n - 1; };

// { sheetName: [ { header: value } ] }
export function readXlsx(buf) {
  const files = unzip(buf), get = n => (files.has(n) ? files.get(n).toString('utf8') : null);
  const shared = [...(get('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]));
  const wb = get('xl/workbook.xml'); if (!wb) throw new Error('not an .xlsx workbook (no xl/workbook.xml)');
  const rels = Object.fromEntries([...(get('xl/_rels/workbook.xml.rels') || '').matchAll(/<Relationship\b[^>]*>/g)].map(m => [(m[0].match(/Id="([^"]+)"/) || [])[1], (m[0].match(/Target="([^"]+)"/) || [])[1]]));
  const out = {};
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescape((m[0].match(/name="([^"]*)"/) || [])[1] || ''), rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
    const target = rels[rid]; if (!target) continue;
    const xml = get(target.startsWith('/') ? target.slice(1) : `xl/${target}`); if (!xml) continue;
    const grid = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      let i = 0;
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1], body = c[2] || '', ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1], type = (attrs.match(/t="(\w+)"/) || [])[1];
        const at = ref ? colIndex(ref) : i; i = at + 1;
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let val = null;
        if (type === 's') val = shared[+v] ?? null;
        else if (type === 'inlineStr') val = texts(body);
        else if (type === 'str') val = v != null ? unescape(v) : null;
        else if (type === 'b') val = v === '1';
        else if (v != null) { const num = +v; val = Number.isFinite(num) ? num : unescape(v); }
        cells[at] = val;
      }
      grid.push(cells);
    }
    const [head = [], ...body] = grid;
    out[name] = body.filter(r => r.some(v => v != null && v !== '')).map(r => Object.fromEntries(head.map((h, k) => [h == null ? `col${k}` : String(h), r[k] ?? null])));
  }
  return out;
}
