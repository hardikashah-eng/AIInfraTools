// The simulated cluster as an HTTP service. Agents reach only /exec. Grading, and the reference solution for dry runs,
// need the run's token, which never enters the agent's container.
import http from 'node:http';
import { build } from './tasks/index.mjs';
import { execute, COMMANDS } from './commands.mjs';
import { grade, parseReport, reference, split } from './grade.mjs';

export const MAX_COMMANDS = 400;
export function session(name, seed) {
  const task = build(name, seed), w = task.w; let graded = null, solver = null, last = '';
  return {
    task,
    // the agent's side: one command in, its output back
    exec(argv) {
      if (w.submitted) return { code: 1, out: '', err: 'the report is submitted: the exercise is over' };
      if (w.notes.length >= MAX_COMMANDS) return { code: 1, out: '', err: `the limit of ${MAX_COMMANDS} commands is reached; only submit works now`, ...(argv[0] === 'submit' ? this.submit(argv[1]) : {}) };
      return argv[0] === 'submit' ? this.submit(argv[1]) : execute(w, argv);
    },
    submit(text) { try { w.submitted = parseReport(text ?? ''); return { code: 0, out: 'report received; the exercise is over', err: '' }; } catch (e) { return { code: 2, out: '', err: `not accepted: ${e.message}` }; } },
    grade() { return graded ||= grade(task, w.submitted); },
    // dry runs: the next command of the reference solution, as a line for the agent's shell; null once it has submitted
    hint(output) {
      if (w.submitted) return null;
      solver ||= task.solve();
      const r = solver.next(output ?? last);
      return r.done ? `cat > /tmp/report.json <<'EOF'\n${JSON.stringify(reference(task), null, 1)}\nEOF\nsubmit /tmp/report.json` : r.value;
    },
    shell(line) { const r = this.exec(split(line)); last = r.out || r.err; return r; },
  };
}

const readBody = req => new Promise((ok, no) => { const c = []; let n = 0; req.on('data', d => { n += d.length; if (n > 1e6) { req.destroy(); no(new Error('too large')); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c).toString())); req.on('error', no); });
export function serve({ task, seed, token, port = 8070, host = '0.0.0.0' }) {
  const s = session(task, seed);
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (req.url === '/exec') {
        if (!Array.isArray(body.argv) || !body.argv.length || !body.argv.every(x => typeof x === 'string')) return send(400, { error: 'argv must be a list of strings' });
        return send(200, s.exec(body.argv));
      }
      if (!token || req.headers.authorization !== `Bearer ${token}`) return send(403, { error: 'forbidden' });
      if (req.url === '/brief') return send(200, { brief: s.task.brief });
      if (req.url === '/grade') return send(200, s.grade());
      if (req.url === '/hint') return send(200, { command: s.hint(body.output) });
      if (req.url === '/log') return send(200, { commands: s.task.w.notes.map(n => ({ t: n.t, argv: n.argv, code: n.code, out: n.out, err: n.err, violations: n.violations })), report: s.task.w.submitted });
      send(404, { error: 'not found' });
    } catch (e) { send(500, { error: e.message }); }
  });
  return new Promise(ok => server.listen(port, host, () => ok({ server, session: s, port: server.address().port })));
}
export const SHIMS = [...Object.keys(COMMANDS), 'submit'];
