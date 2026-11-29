#!/usr/bin/env node
// Copies the Grafana provisioning and dashboard the Docker Compose install uses into the Helm chart (Helm reads files
// only from inside the chart). `--check` exits 1 when the chart's copies are stale (CI and tests/deploy.test.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'deploy/helm/aiinfratools/files/grafana');
const G = 'fleetops/deploy/compose/grafana/provisioning';
export const FILES = {
  'datasource.yaml': () => fs.readFileSync(path.join(ROOT, G, 'datasources/fleetops.yaml'), 'utf8'),
  'dashboards.yaml': () => fs.readFileSync(path.join(ROOT, G, 'dashboards/fleetops.yaml'), 'utf8'),
  // the same substitution install-docker.sh makes: the dashboard's data source input → the provisioned uid
  'fleetops.json': () => fs.readFileSync(path.join(ROOT, 'fleetops/deploy/grafana-dashboard.json'), 'utf8').replace(/\$\{DS_FLEETOPS\}/g, 'fleetops'),
};

export function stale() {
  return Object.entries(FILES).filter(([f, src]) => { const p = path.join(OUT, f); return !fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== src(); }).map(([f]) => f);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) { const s = stale(); if (s.length) { console.error(`stale in the chart: ${s.join(', ')} (run node deploy/helm/sync-files.mjs)`); process.exit(1); } console.log('chart files up to date'); }
  else { fs.mkdirSync(OUT, { recursive: true }); for (const [f, src] of Object.entries(FILES)) fs.writeFileSync(path.join(OUT, f), src()); console.log(`wrote ${Object.keys(FILES).length} files to ${path.relative(ROOT, OUT)}`); }
}
