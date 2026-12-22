// The network legs between sites, from measurements that already exist: curl `-w '%{json}'` probes, Prometheus
// blackbox_exporter HTTP probes, or samples already split into phases. Each leg (from site → to site) gets its phase
// percentiles (DNS, TCP connect, TLS, server, transfer), its failure classes, and a lead: which phase dominates and
// what that usually means. Read-only and offline; site names only, never hostnames. A lead needs at least `minSamples`
// samples, and the server phase is never blamed on the network.
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const present = s => typeof s === 'string' && s.trim().length > 0;
const list = v => (Array.isArray(v) ? v : []);
const PHASES = ['dnsMs', 'connectMs', 'tlsMs', 'serverMs', 'transferMs'];
// A probe that reuses an open connection does no DNS lookup, TCP connect or TLS handshake (curl counts it as
// num_connects 0: "number of new connects made in the recent transfer", curl's -w documentation), so its near-zero
// values say nothing about those phases. Their percentiles count only probes that opened a new connection.
const NEW_CONNECTION_PHASES = new Set(['dnsMs', 'connectMs', 'tlsMs']);
// The server lead, like the dns, handshake and distance leads, needs an absolute floor as well as dominance: a 4 ms
// time to first byte over a 1 ms link dominates but is healthy. 100 ms is the Path Doctor's own floor for a large
// component, the default `thresholdMs` that diagnosePaths applies to the engine's first content (path-diagnose.mjs,
// docs/PATH-DOCTOR.md), and the server phase is the destination engine's time to first byte.
const SERVER_FLOOR_MS = 100;

function pct(xs, p) {
  const v = xs.filter(finite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
}
const round = x => (x == null ? null : Math.round(x * 10) / 10);

// curl -w '%{json}': cumulative seconds since the start → per-phase ms
export function fromCurl(c) {
  const s = k => (finite(c?.[k]) ? c[k] * 1000 : null);
  const dns = s('time_namelookup'), conn = s('time_connect'), app = s('time_appconnect'), pre = s('time_pretransfer'), start = s('time_starttransfer'), total = s('time_total');
  const ok = c?.exitcode === 0 && (!Number.isInteger(c?.http_code) || (c.http_code > 0 && c.http_code < 500));
  const tlsMs = app != null && conn != null && app > 0 ? app - conn : 0;
  return {
    dnsMs: dns, connectMs: conn != null && dns != null ? conn - dns : null, tlsMs,
    serverMs: start != null && pre != null && start > 0 ? start - pre : null, transferMs: total != null && start != null && start > 0 ? total - start : null,
    totalMs: total, ok, error: ok ? null : curlError(c), reused: c?.num_connects === 0,
  };
}
function curlError(c) {
  const code = c?.exitcode;
  if (code === 6) return 'dns';
  if (code === 7) return 'connect';
  if (code === 28) return 'timeout';
  if (code === 35 || code === 51 || code === 58 || code === 60) return 'tls';
  if (Number.isInteger(c?.http_code) && c.http_code >= 500) return `http_${c.http_code}`;
  return code ? `curl_${code}` : 'unknown';
}

// blackbox_exporter /probe output (Prometheus text) → per-phase ms
export function fromBlackbox(text) {
  const phase = {}, g = {};
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][\w:]*)(?:\{([^}]*)\})?\s+(\S+)/);
    if (!m) continue;
    const v = Number(m[3]);
    if (m[1] === 'probe_http_duration_seconds') { const p = (m[2] || '').match(/phase="(\w+)"/); if (p) phase[p[1]] = v * 1000; } else g[m[1]] = v;
  }
  const ok = g.probe_success === 1;
  return {
    dnsMs: phase.resolve ?? (finite(g.probe_dns_lookup_time_seconds) ? g.probe_dns_lookup_time_seconds * 1000 : null), connectMs: phase.connect ?? null, tlsMs: phase.tls ?? 0,
    serverMs: phase.processing ?? null, transferMs: phase.transfer ?? null, totalMs: finite(g.probe_duration_seconds) ? g.probe_duration_seconds * 1000 : null,
    ok, error: ok ? null : g.probe_http_status_code >= 500 ? `http_${g.probe_http_status_code}` : phase.connect == null && phase.resolve == null ? 'dns' : 'probe_failed', reused: false,
  };
}

export function analyzeNetwork(input = {}, { minSamples = 20, dnsMs = 50, handshakeMs = 150, rttMs = 60, serverMs = SERVER_FLOOR_MS, errorRate = 0.01 } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('network must be an object');
  const samples = [], excluded = { samples: 0, curl: 0, blackbox: 0 };
  const leg = (s, kind, phases) => {
    if (!present(s?.from) || !present(s?.to)) { excluded[kind]++; return; }
    samples.push({ from: s.from, to: s.to, t: finite(s.t) ? s.t : null, ...phases });
  };
  for (const s of list(input.samples)) leg(s, 'samples', { ...Object.fromEntries(PHASES.map(p => [p, finite(s?.[p]) ? s[p] : null])), totalMs: finite(s?.totalMs) ? s.totalMs : null, ok: s?.ok !== false, error: s?.ok === false ? (present(s.error) ? s.error : 'unknown') : null, reused: s?.reused === true });
  for (const s of list(input.curl)) leg(s, 'curl', fromCurl(s));
  for (const s of list(input.blackbox)) leg(s, 'blackbox', fromBlackbox(s?.metrics));
  const by = new Map();
  for (const s of samples) { const k = `${s.from}\u0000${s.to}`; if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
  const legs = [...by.values()].map(ss => {
    const okS = ss.filter(s => s.ok), newS = okS.filter(s => !s.reused), errors = {};
    for (const s of ss) if (!s.ok) errors[s.error] = (errors[s.error] || 0) + 1;
    const at = q => Object.fromEntries(PHASES.map(p => [p, round(pct((NEW_CONNECTION_PHASES.has(p) ? newS : okS).map(s => s[p]), q))]));
    const out = { from: ss[0].from, to: ss[0].to, samples: ss.length, failed: ss.length - okS.length, errors, p50: at(50), p95: at(95),
      reusedShare: okS.length ? round((okS.length - newS.length) / okS.length) : null, newConnections: newS.length };
    Object.assign(out, lead(out, { minSamples, dnsMs, handshakeMs, rttMs, serverMs, errorRate }));
    if (okS.length && !newS.length && out.lead !== 'insufficient' && out.lead !== 'failing') out.why += '; DNS, connect and TLS not measured: every probe reused a connection';
    return out;
  }).sort((a, b) => RANK[b.lead] - RANK[a.lead] || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { coverage: samples.length ? 'observed' : 'missing', legs, excluded,
    notes: ['Leads, not root causes: probes measure the path a probe took, which may differ from production traffic.', 'The server phase is the destination’s time to first byte; it is never attributed to the network.'] };
}
const RANK = { failing: 6, dns: 5, handshake: 4, distance: 3, server: 2, ok: 1, insufficient: 0 };

function lead(l, { minSamples, dnsMs, handshakeMs, rttMs, serverMs, errorRate }) {
  if (l.samples < minSamples) return { lead: 'insufficient', why: `${l.samples} sample(s); at least ${minSamples} needed` };
  if (l.failed / l.samples > errorRate) {
    const top = Object.entries(l.errors).sort((a, b) => b[1] - a[1])[0];
    return { lead: 'failing', why: `${l.failed} of ${l.samples} probes failed, most with ${top[0]} (${top[1]})`, next: top[0] === 'dns' ? 'check the resolver used at the source site and the record’s TTL' : top[0] === 'tls' ? 'check certificates and the TLS policy on both ends' : 'check reachability (security groups, firewalls, the interconnect) and the destination’s health' };
  }
  const { dnsMs: d, connectMs: c, tlsMs: t, serverMs: s } = l.p95;
  if (d != null && d > dnsMs && d >= (c ?? 0)) return { lead: 'dns', why: `DNS takes ${d} ms at p95`, next: 'cache resolution at the gateway (or raise the TTL); a resolver in the source site' };
  if ((c ?? 0) + (t ?? 0) > handshakeMs && (l.reusedShare ?? 0) < 0.5) return { lead: 'handshake', why: `connect + TLS take ${round((c ?? 0) + (t ?? 0))} ms at p95 on ${Math.round(100 * (1 - (l.reusedShare ?? 0)))}% new connections`, next: 'keep connections alive and pooled at the gateway to this site; each request pays the handshake today' };
  if (l.p50.connectMs != null && l.p50.connectMs > rttMs) return { lead: 'distance', why: `a TCP connect takes ${l.p50.connectMs} ms at p50 over ${l.newConnections} new connection${l.newConnections === 1 ? '' : 's'}: about one round trip`, next: 'the sites are far apart: route latency-sensitive traffic to a nearer site, or keep a warm replica closer' };
  if (s != null && s > serverMs && s > 2 * ((d ?? 0) + (c ?? 0) + (t ?? 0) + (l.p95.transferMs ?? 0))) return { lead: 'server', why: `the destination takes ${s} ms to first byte at p95; the network phases are small`, next: 'look at the destination (queueing, load, cold replicas), not the network' };
  return { lead: 'ok', why: 'every phase within its threshold' };
}
