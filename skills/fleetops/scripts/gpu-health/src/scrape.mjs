// Reading one exporter's /metrics for `gpu-health watch`.
//
// A scrape that fails says why, by URL: an HTTP status (a wrong path or port answers 404 with a text page, which would
// otherwise parse as zero samples), a refused connection, a host that does not resolve, or no answer in time. Messages
// name the URL without its user, password, query or fragment, so a token in the URL never reaches a log.

export class ScrapeError extends Error {}

// scheme://host:port/path: what a log may show of an exporter URL
export function urlLabel(u) {
  try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname}`; } catch { return '(not a URL)'; }
}

// Check every --scrape entry before the first tick, so a typo fails once instead of every interval.
// Returns the entries that are not http(s) URLs, as 1-based positions (the entry itself may hold a secret).
export function badScrapeUrls(urls) {
  const bad = [];
  urls.forEach((u, i) => { let ok = false; try { ok = /^https?:$/.test(new URL(u).protocol); } catch { /* not a URL */ } if (!ok) bad.push(i + 1); });
  return bad;
}

const NET = {
  ECONNREFUSED: 'connection refused: nothing listens on that port',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'host not found (DNS did not answer)',
  ECONNRESET: 'the connection was reset',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ETIMEDOUT: 'the connection timed out',
};

function why(e, timeoutMs) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return `no answer in ${timeoutMs / 1000} s`;
  const c = e && e.cause;
  const code = (c && c.code) || (e && e.code);
  if (code && NET[code]) return NET[code];
  if (code) return `unreachable (${code})`;
  return `unreachable (${(c && c.message) || (e && e.message) || 'unknown error'})`;
}

// fetch() refuses a URL with credentials in it, so user:password@ becomes a Basic Authorization header.
function request(u) {
  const x = new URL(u), headers = {};
  if (x.username || x.password) {
    headers.authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(x.username)}:${decodeURIComponent(x.password)}`).toString('base64');
    x.username = ''; x.password = '';
  }
  return { url: x.href, headers };
}

// The exporter's text, or a ScrapeError that says what went wrong and where.
export async function scrapeExporter(u, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const where = urlLabel(u);
  let req;
  try { req = request(u); } catch { throw new ScrapeError(`scrape ${where}: cannot read the URL (its user or password is not URL-encoded?)`); }
  let r;
  try { r = await fetchImpl(req.url, { headers: req.headers, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new ScrapeError(`scrape ${where}: ${why(e, timeoutMs)}`); }
  if (!r.ok) {
    try { await r.body?.cancel(); } catch { /* the body is not needed */ }
    const hint = r.status === 404 ? ': check the path (exporters serve /metrics)'
      : r.status === 401 || r.status === 403 ? ': the exporter wants credentials this URL does not carry, or refuses them' : '';
    throw new ScrapeError(`scrape ${where}: HTTP ${r.status}${r.statusText ? ' ' + r.statusText : ''}${hint}`);
  }
  try { return await r.text(); } catch (e) { throw new ScrapeError(`scrape ${where}: the answer broke off (${why(e, timeoutMs)})`); }
}
