import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyzeNetwork, fromCurl, fromBlackbox } from '../src/path-network.mjs';
import { diagnoseEvidence } from '../src/path-report.mjs';

const example = JSON.parse(fs.readFileSync(new URL('../examples/path-network-storage.json', import.meta.url), 'utf8'));
// curl -w '%{json}' timings are cumulative seconds
const curl = (o = {}) => ({ time_namelookup: 0.002, time_connect: 0.012, time_appconnect: 0.04, time_pretransfer: 0.0402, time_starttransfer: 0.3402, time_total: 0.3452, http_code: 200, exitcode: 0, num_connects: 1, ...o });
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const sample = (o = {}) => ({ from: 'a', to: 'b', dnsMs: 1, connectMs: 5, tlsMs: 10, serverMs: 20, transferMs: 2, ...o });

test('curl: cumulative seconds become phases in ms; exit codes and HTTP 5xx become failure classes', () => {
  const p = fromCurl(curl());
  assert.deepEqual(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10) / 10 : v])),
    { dnsMs: 2, connectMs: 10, tlsMs: 28, serverMs: 300, transferMs: 5, totalMs: 345.2, ok: true, error: null, reused: false });
  assert.equal(fromCurl(curl({ time_appconnect: 0 })).tlsMs, 0, 'plain HTTP has no TLS phase');
  assert.equal(fromCurl(curl({ num_connects: 0 })).reused, true);
  for (const [o, e] of [[{ exitcode: 6 }, 'dns'], [{ exitcode: 7 }, 'connect'], [{ exitcode: 28 }, 'timeout'], [{ exitcode: 60 }, 'tls'], [{ exitcode: 56 }, 'curl_56'], [{ http_code: 503 }, 'http_503']])
    assert.equal(fromCurl(curl(o)).error, e, JSON.stringify(o));
  assert.equal(fromCurl(curl({ http_code: 404 })).ok, true, 'a 4xx is an answer from the destination, not a network failure');
  assert.equal(fromCurl({ exitcode: undefined }).error, 'unknown');
  const failed = fromCurl(curl({ exitcode: 7, time_starttransfer: 0, time_total: 0.012 }));
  assert.deepEqual([failed.serverMs, failed.transferMs], [null, null]);
});

test('blackbox_exporter: phases from probe_http_duration_seconds, success, and failure classes', () => {
  const text = '# HELP probe_http_duration_seconds x\nprobe_http_duration_seconds{phase="resolve"} 0.003\nprobe_http_duration_seconds{phase="connect"} 0.07\n' +
    'probe_http_duration_seconds{phase="tls"} 0.02\nprobe_http_duration_seconds{phase="processing"} 0.15\nprobe_http_duration_seconds{phase="transfer"} 0.001\nprobe_success 1\nprobe_duration_seconds 0.25\nnot a metric line {\n';
  const p = fromBlackbox(text);
  assert.deepEqual([p.dnsMs, p.connectMs, p.tlsMs, p.serverMs, p.transferMs, p.totalMs, p.ok], [3, 70, 20, 150, 1, 250, true]);
  assert.equal(fromBlackbox('probe_success 0\nprobe_http_status_code 502\nprobe_http_duration_seconds{phase="connect"} 0.01\n').error, 'http_502');
  assert.equal(fromBlackbox('probe_success 0\n').error, 'dns');
  assert.equal(fromBlackbox('probe_success 0\nprobe_http_duration_seconds{phase="resolve"} 0.01\n').error, 'probe_failed');
  assert.equal(fromBlackbox('probe_success 1\nprobe_dns_lookup_time_seconds 0.004\n').dnsMs, 4);
  assert.equal(fromBlackbox(undefined).ok, false);
});

test('leads: failing, dns, handshake, distance, server, ok and insufficient; worst first', () => {
  const r = analyzeNetwork({
    samples: [
      ...many(30, i => sample({ from: 'gw', to: 'slow-dns', dnsMs: 120 + i })),
      ...many(30, () => sample({ from: 'gw', to: 'new-conns', connectMs: 60, tlsMs: 110 })),
      ...many(30, i => sample({ from: 'gw', to: 'pooled', ...(i < 10 ? { connectMs: 70, tlsMs: 110 } : { dnsMs: 0, connectMs: 0.1, tlsMs: 0, reused: true }) })),
      ...many(30, () => sample({ from: 'gw', to: 'far', connectMs: 80, tlsMs: 0 })),
      ...many(30, () => sample({ from: 'gw', to: 'busy', serverMs: 900 })),
      ...many(30, () => sample({ from: 'gw', to: 'fine' })),
      ...many(30, i => sample({ from: 'gw', to: 'down', ...(i < 5 ? { ok: false, error: 'tls' } : {}) })),
      ...many(30, i => sample({ from: 'gw', to: 'dark', ...(i < 5 ? { ok: false } : {}) })),
      ...many(30, i => sample({ from: 'gw', to: 'unresolved', ...(i < 5 ? { ok: false, error: 'dns' } : {}) })),
      ...many(5, () => sample({ from: 'gw', to: 'thin' })),
      { to: 'nowhere' }, null,
    ],
    curl: [{ from: 'x' }], blackbox: [{ to: 'y' }],
  });
  const lead = Object.fromEntries(r.legs.map(l => [l.to, l.lead]));
  assert.deepEqual(lead, { dark: 'failing', down: 'failing', unresolved: 'failing', 'slow-dns': 'dns', 'new-conns': 'handshake', far: 'distance', pooled: 'distance', busy: 'server', fine: 'ok', thin: 'insufficient' });
  assert.deepEqual(r.legs.map(l => l.lead).slice(0, 3), ['failing', 'failing', 'failing']);
  const by = to => r.legs.find(l => l.to === to);
  assert.match(by('down').next, /certificates/);
  assert.match(by('dark').why, /5 of 30 probes failed, most with unknown/);
  assert.match(by('dark').next, /reachability/);
  assert.match(by('unresolved').next, /resolver/);
  assert.match(by('new-conns').why, /connect \+ TLS take 170 ms at p95 on 100% new connections/);
  assert.match(by('new-conns').next, /keep connections alive/);
  assert.equal(by('pooled').reusedShare, 0.7, 'pooled connections do not pay the handshake, so it is not the lead');
  assert.match(by('busy').next, /not the network/);
  assert.match(by('thin').why, /5 sample\(s\); at least 20 needed/);
  assert.deepEqual(r.excluded, { samples: 2, curl: 1, blackbox: 1 });
  assert.equal(r.coverage, 'observed');
  assert.deepEqual(analyzeNetwork({}).legs, []);
  assert.equal(analyzeNetwork({}).coverage, 'missing');
  assert.equal(analyzeNetwork({ samples: many(4, () => sample()) }, { minSamples: 3 }).legs[0].lead, 'ok', 'options apply');
  assert.throws(() => analyzeNetwork([]), /network must be an object/);
  assert.throws(() => analyzeNetwork(null), /network must be an object/);
});

test('the example: curl and blackbox legs in the report, only when the section is supplied', () => {
  const r = diagnoseEvidence(example);
  assert.deepEqual(r.network.legs.map(l => [l.from, l.to, l.lead]), [['onprem', 'cloud', 'failing'], ['onprem', 'neocloud', 'handshake'], ['cloud', 'onprem', 'distance'], ['gateway', 'onprem', 'server']]);
  assert.ok(!('network' in diagnoseEvidence({})), 'older evidence files report exactly as before');
  assert.doesNotMatch(JSON.stringify(r.network), /https?:|\.internal/);
});

test('connect, TLS and DNS percentiles count only probes that opened a new connection', () => {
  // A far site probed in one curl run: the first probe connects (num_connects 1), the next 29 reuse it (num_connects 0).
  // Reused probes do no lookup, connect or handshake, so their near-zero phases must not pull the percentiles down.
  const far = many(30, i => ({ from: 'gw', to: 'far', ...curl(i % 3 === 0
    ? { time_namelookup: 0.002, time_connect: 0.082, time_appconnect: 0.112, time_pretransfer: 0.1122, time_starttransfer: 0.1322, time_total: 0.1342 }
    : { time_namelookup: 0.0001, time_connect: 0.0002, time_appconnect: 0.0003, time_pretransfer: 0.0004, time_starttransfer: 0.0204, time_total: 0.0224, num_connects: 0 }) }));
  const leg = analyzeNetwork({ curl: far }).legs[0];
  assert.equal(leg.reusedShare, 0.7);
  assert.equal(leg.newConnections, 10);
  assert.equal(leg.p50.connectMs, 80, 'the median TCP connect is a new connection’s, not a reused one’s ~0');
  assert.equal(leg.p50.tlsMs, 30);
  assert.equal(leg.p50.dnsMs, 2);
  assert.equal(leg.p50.serverMs, 20, 'server and transfer still count every probe');
  assert.equal(leg.lead, 'distance');
  assert.match(leg.why, /80 ms at p50 over 10 new connections/);

  // Every probe reused a connection: nothing measured the handshake, and the leg says so instead of reporting ~0 ms.
  const pooled = analyzeNetwork({ samples: many(30, () => sample({ to: 'pooled', connectMs: 0.1, tlsMs: 0, dnsMs: 0, reused: true })) }).legs[0];
  assert.equal(pooled.newConnections, 0);
  assert.deepEqual([pooled.p50.dnsMs, pooled.p50.connectMs, pooled.p50.tlsMs, pooled.p95.connectMs, pooled.p95.tlsMs], [null, null, null, null, null]);
  assert.match(pooled.why, /DNS, connect and TLS not measured: every probe reused a connection/);
});
