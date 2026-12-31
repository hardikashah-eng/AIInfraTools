// Amazon Bedrock cross-Region inference profiles: where a request sent to one is processed.
//
// A model ID such as eu.anthropic.claude-fable-5-2 or global.anthropic.claude-sonnet-4-5-20250929-v1:0 is not a
// model in the Region the gateway calls: it is an inference profile, and Bedrock picks the Region that runs the
// request from the profile's destination list. A global profile can be "processed by compute across supported
// commercial AWS Regions worldwide"; a geographic one keeps processing inside its geography, and AWS warns not to
// "rely on the geographic prefix in an inference profile ID alone to determine where requests can be routed": the
// destinations depend on the profile and on the source Region it is called from
// (https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html,
// https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html).
//
// So the destinations come from what Bedrock itself returns: `aws bedrock get-inference-profile` (or
// list-inference-profiles) saved as JSON, one file per source Region. Each entry's models[].modelArn names a
// destination Region (arn:aws:bedrock:eu-west-1::foundation-model/…); a region-less ARN (arn:aws:bedrock:::…), which
// a global profile lists, is any commercial Region. Without that output: a global profile is any commercial Region
// (AWS says so), a policy's regions.bedrockProfiles map can name the destinations, and anything else is unknown.

// Profile ID prefixes seen in AWS's documentation and Bedrock's document history (global, us, eu, apac, jp, au, in),
// plus ca and us-gov. Only used to recognise a profile: the prefix never decides its destinations.
export const PREFIXES = ['global', 'us', 'us-gov', 'eu', 'apac', 'jp', 'au', 'ca', 'in'];
export const SOURCES = {
  global: 'https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html',
  support: 'https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html',
};

const ARN = /^arn:aws[\w-]*:bedrock:([a-z0-9-]*):(\d*):(inference-profile|application-inference-profile)\/(.+)$/;
const ID = new RegExp(`^(${PREFIXES.map(p => p.replace('-', '\\-')).join('|')})\\.([a-z0-9-]+)\\.(.+)$`);
const glob = p => new RegExp('^' + String(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');

// The model a LiteLLM deployment or an Agent Router backendRef sends to Bedrock: bedrock/<id>,
// bedrock/converse/<id>, bedrock/invoke/<id>, or an ARN (in model or in model_id).
export function bedrockModel(model, modelId) {
  for (const v of [modelId, model]) {
    if (v == null || String(v).startsWith('os.environ/')) continue;
    const s = String(v), i = s.indexOf('arn:');
    if (i >= 0) return s.slice(i);
  }
  if (model == null) return null;
  const s = String(model);
  return s.slice(s.lastIndexOf('/') + 1) || null;
}

// What the model string names: a system-defined profile (global or geographic), an application profile, or neither.
export function profileOf(model) {
  if (!model) return null;
  const s = String(model).trim();
  const a = ARN.exec(s);
  if (a) {
    if (a[3] === 'application-inference-profile') return { kind: 'application', id: s, arn: s, region: a[1] || null };
    const m = ID.exec(a[4]);
    return { kind: m && m[1] === 'global' ? 'global' : 'geographic', id: a[4], prefix: m ? m[1] : null, arn: s, region: a[1] || null };
  }
  const m = ID.exec(s);
  return m ? { kind: m[1] === 'global' ? 'global' : 'geographic', id: s, prefix: m[1], arn: null, region: null } : null;
}

const regionOfArn = arn => { const m = /^arn:aws[\w-]*:bedrock:([a-z0-9-]*):/.exec(String(arn || '')); return m ? m[1] || '*' : null; };

// get-inference-profile output (one object), list-inference-profiles output ({inferenceProfileSummaries}), or an
// array of either, from any number of files → one entry per profile and source Region.
export function readProfiles(docs) {
  const out = [], bad = [];
  const one = (p, file) => {
    if (!p || typeof p !== 'object' || (!p.inferenceProfileArn && !p.inferenceProfileId)) { bad.push(file); return; }
    const arn = p.inferenceProfileArn ? String(p.inferenceProfileArn) : null;
    const source = arn ? regionOfArn(arn) : null;
    const dest = [...new Set((Array.isArray(p.models) ? p.models : []).map(m => regionOfArn(m && m.modelArn)).filter(Boolean))];
    out.push({ id: p.inferenceProfileId ? String(p.inferenceProfileId) : (arn || '').split('/').pop(), arn, source: source === '*' ? null : source, type: p.type || null, destinations: dest.includes('*') ? ['*'] : dest.sort(), file });
  };
  for (const { doc, file } of docs) {
    const items = Array.isArray(doc) ? doc : doc && Array.isArray(doc.inferenceProfileSummaries) ? doc.inferenceProfileSummaries : [doc];
    const before = out.length;
    for (const p of items) one(p, file);
    if (out.length === before && !bad.includes(file)) bad.push(file);
  }
  return { profiles: out, bad: [...new Set(bad)] };
}

// Where a request to this profile, called from this source Region, can be processed.
// → { destinations: [regions] | ['*'] | null, source: 'where that came from' }
export function destinationsOf(p, sourceRegion, { profiles = [], policy = {} } = {}) {
  const src = p.region || sourceRegion || null;
  const sameId = profiles.filter(x => (p.arn && x.arn === p.arn) || x.id === p.id || (x.arn && x.arn.endsWith('/' + p.id)));
  const exact = sameId.filter(x => x.destinations.length && (!src || !x.source || x.source === src));
  if (exact.length) {
    const d = [...new Set(exact.flatMap(x => x.destinations))];
    const from = [...new Set(exact.map(x => x.source).filter(Boolean))];
    return { destinations: d.includes('*') ? ['*'] : d.sort(), source: `get-inference-profile ${p.kind === 'application' ? p.id.split('/').pop() : p.id}${from.length ? ` from ${from.join(', ')}` : ''}${!src && from.length > 1 ? ' (no calling Region set: every one counted)' : ''}` };
  }
  const map = (policy.regions && policy.regions.bedrockProfiles) || {};
  for (const [pat, regions] of Object.entries(map)) if (glob(pat).test(p.id)) return { destinations: [].concat(regions || []).map(String), source: `regions.bedrockProfiles "${pat}"` };
  if (p.kind === 'global') return { destinations: ['*'], source: `global inference profile ${p.id}: any supported commercial AWS Region` };
  const other = sameId.length ? ` (the files have it from ${[...new Set(sameId.map(x => x.source || '?'))].join(', ')}, not ${src})` : '';
  if (p.kind === 'application') return { destinations: null, source: `application inference profile ${p.id}: its Regions are those of the model or profile it was made from; not in --bedrock-profiles${other}` };
  return { destinations: null, source: `${p.prefix}. inference profile ${p.id}${src ? ` called from ${src}` : ''}: destination Regions not in --bedrock-profiles${other} (AWS: the prefix alone does not say where it routes)` };
}
