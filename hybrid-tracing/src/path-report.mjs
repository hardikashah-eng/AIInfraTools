// One evidence file -> one Hybrid Path Doctor report, for the browser page (web/). It assembles the report exactly as
// `aiinfra hybrid diagnose|doctor --json` does; tests/path-report.test.mjs runs both on the examples and requires the
// same output. Pure functions: no file, network or clock access.
import { diagnosePaths, requestsFromPathOtlp } from './path-diagnose.mjs';
import { importLiteLLM } from './path-litellm.mjs';
import { analyzeKv } from './path-kv.mjs';
import { analyzeKvCurves } from './path-kv-curves.mjs';
import { analyzeFabric } from './path-fabric.mjs';
import { analyzeFallback } from './path-fallback.mjs';
import { analyzeNetwork } from './path-network.mjs';
import { analyzeStorage } from './path-storage.mjs';

// Path Doctor evidence: requests or otlp, plus optional kv, kvCurve, fabric, fallback, network and storage sections.
export function diagnoseEvidence(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('input must be an object');
  if (data.requests !== undefined && data.otlp !== undefined) throw new Error('provide requests or otlp, not both');
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) throw new Error('unsupported input schemaVersion');
  const requests = data.requests ?? (data.otlp === undefined ? [] : requestsFromPathOtlp(data.otlp));
  const result = {
    schemaVersion: 1,
    paths: diagnosePaths(requests, data.pathOptions),
    kv: data.kv ? analyzeKv(data.kv.samples, data.kv.options) : null,
    fabric: data.fabric ? analyzeFabric(data.fabric, data.fabric.options) : null,
    fallback: data.fallback ? analyzeFallback(data.fallback, data.fallback.options) : null,
  };
  if (data.kvCurve !== undefined) result.kvCurve = analyzeKvCurves(data.kvCurve.samples, data.kvCurve.options);
  // network legs between sites and model loads across them; present only when supplied, so older reports are unchanged
  if (data.network !== undefined) result.network = analyzeNetwork(data.network, data.network?.options);
  if (data.storage !== undefined) result.storage = analyzeStorage(data.storage, { ...data.storage?.options, requests: Array.isArray(data.requests) ? data.requests : [] });
  if (data.fallback?.cloudtrail !== undefined) {
    const eligible = result.fallback.requests.length > 0 && result.fallback.requests.every(r => r.placementGate === 'policy_pass');
    result.processingPlacementGate = eligible ? 'policy_pass' : 'withhold';
    if (!eligible) {
      for (const cohort of result.kv?.cohorts ?? []) {
        cohort.recommendation = null;
        cohort.notes.push('Withheld: provider processing policy failed or evidence was incomplete.');
      }
      for (const curve of result.kvCurve?.curves ?? []) {
        curve.bracket = null;
        curve.verdict = 'withheld_processing_policy';
      }
    }
  }
  return result;
}

// A saved LiteLLM OTel v2 export (one envelope, an array, or {otlp: [...]}), mapped to sites.
export function litellmReport(data, { service, sites = {} } = {}) {
  const batches = Array.isArray(data) ? data : Array.isArray(data?.otlp) ? data.otlp : [data];
  const { requests, checks, next } = importLiteLLM(batches, { service, sites });
  const paths = diagnosePaths(requests, data?.pathOptions);
  return { schemaVersion: 1, paths, kv: null, fabric: null, fallback: null, preflight: { checks, next } };
}

// Is this a raw OTLP export (one envelope or an array of them) rather than Path Doctor evidence? The browser page uses
// it to pick the entry point; evidence that carries enriched spans under `otlp` is still evidence.
export function looksLikeOtlpExport(data) {
  const batches = Array.isArray(data) ? data : data && typeof data === 'object' && 'resourceSpans' in data ? [data] : [];
  return batches.length > 0 && batches.every(b => b && typeof b === 'object' && Array.isArray(b.resourceSpans));
}
