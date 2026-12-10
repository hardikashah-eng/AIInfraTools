// Records by kind ({ kind: [records] }, the shape of examples/query/fleet.json) into a store, with no node built-ins:
// `fleetops query demo` and `query ui --demo` load the demo fleet with it (example.mjs), and the hosted Infrascry page
// loads the same fleet into a store in memory in the browser.
import { KINDS } from '../schema.mjs';

export function loadRecords(store, records) {
  const out = {};
  for (const [kind, recs] of Object.entries(records || {})) if (Object.hasOwn(KINDS, kind)) out[kind] = store.append(kind, recs, { dedupe: true }).written;
  if (typeof store.flush === 'function') store.flush();
  return out;
}
