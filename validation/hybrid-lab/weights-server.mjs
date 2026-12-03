#!/usr/bin/env node
// A stand-in for an object store holding model weights: GET / returns --bytes of zeros at --rate bytes a second, the
// bandwidth one node gets from the store. The hybrid lab's cold starts download from it.
import http from 'node:http';

const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const port = +arg('port'), total = +arg('bytes'), rate = +arg('rate');
const CHUNK = 64 * 1024, TICK = 20; // ms

http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total });
  const t0 = Date.now(), buf = Buffer.alloc(CHUNK);
  let sent = 0;
  const pump = () => {
    // send what the rate allows by now, in chunks
    const allowed = Math.min(total, Math.floor((Date.now() - t0) / 1000 * rate));
    while (sent < allowed) { const n = Math.min(CHUNK, allowed - sent); res.write(n === CHUNK ? buf : buf.subarray(0, n)); sent += n; }
    if (sent >= total) return res.end();
    setTimeout(pump, TICK);
  };
  pump();
}).listen(port, '127.0.0.1');
