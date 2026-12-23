// Timestamps as they appear in exports, to epoch seconds.

// US Pacific local time (with DST) for traces that record wall-clock time without a zone.
function usDst(y, m, d, h) { // second Sunday of March 02:00 to first Sunday of November 02:00
  const nth = (month, n) => { const first = new Date(Date.UTC(y, month, 1)).getUTCDay(); return 1 + ((7 - first) % 7) + 7 * (n - 1); };
  const start = nth(2, 2), end = nth(10, 1);
  if (m < 2 || m > 10) return false;
  if (m > 2 && m < 10) return true;
  if (m === 2) return d > start || (d === start && h >= 2);
  return d < end || (d === end && h < 2);
}
const ZONES = { UTC: 0, Z: 0, GMT: 0, PST: -8, PDT: -7, MST: -7, MDT: -6, CST: -6, CDT: -5, EST: -5, EDT: -4 };

// A calendar date that exists: month 1-12, day 1 to that month's last day (Gregorian leap years). Date.UTC and
// Date.parse both roll an impossible date into a real one (2026-13-45 is 2027-02-14, 2026-02-30 is 2026-03-02), so
// a typo used to be read as a different day with no error; checking first lets it come back as "can't read" (null).
const isLeap = y => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const realDate = (y, mo, d) => mo >= 1 && mo <= 12 && d >= 1 && d <= [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
// Clock fields as the ECMAScript date-time format takes them (ECMA-262 §21.4.1.32): hours 00-23 or exactly 24:00:00
// (end of day), minutes and seconds 00-59; a numeric zone offset's hours 00-23 and minutes 00-59.
const realClock = (h, mi, se, frac) => mi <= 59 && se <= 59 && (h <= 23 || (h === 24 && mi === 0 && se === 0 && !(+frac > 0)));

// "2017-11-08 00:00:00 PST", "2017-10-07 01:12:09" (zone given by `tz`: 'pacific' | 'utc'), ISO strings, epoch s/ms.
// null when it can't be read, an impossible date or clock (2026-13-45, 2026-02-30, 25:00:00) included.
export function toEpoch(v, { tz = 'utc' } = {}) {
  if (v == null || v === '' || v === 'None') return null;
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) { const n = +s; return n > 1e12 ? n / 1000 : n; }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*([A-Z]{1,4}|[+-]\d{2}:?\d{2})?$/);
  if (!m) {
    const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})(?!\d)/);
    if (ymd && !realDate(+ymd[1], +ymd[2], +ymd[3])) return null;
    const p = Date.parse(s); return Number.isNaN(p) ? null : p / 1000;
  }
  const [, y, mo, d, h, mi, se, frac, zone] = m;
  if (!realDate(+y, +mo, +d) || !realClock(+h, +mi, +se, frac)) return null;
  const base = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se) / 1000 + (frac ? +frac : 0);
  let off;
  if (zone && ZONES[zone] != null) off = ZONES[zone];
  else if (zone && /^[+-]/.test(zone)) {
    const z = zone.replace(':', '');
    if (+z.slice(1, 3) > 23 || +z.slice(3, 5) > 59) return null;
    off = (z[0] === '-' ? -1 : 1) * (+z.slice(1, 3) + +z.slice(3, 5) / 60);
  } else if (zone) return null; // a letter zone it doesn't know (CET): was NaN, which got past every `== null` check
  else if (tz === 'pacific') off = usDst(+y, +mo - 1, +d, +h) ? -7 : -8;
  else off = 0;
  return base - off * 3600;
}
