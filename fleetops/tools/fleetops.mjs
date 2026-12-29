#!/usr/bin/env node
// fleetops: the shared data layer for AIInfraTools, with calibration, root-cause analysis and optimization on top.
// This file parses arguments and dispatches; each area's commands live in cmd/<area>.mjs (data, calibrate, incidents,
// capacity, shadow, rollout, training, serving, server), with shared helpers in cmd/common.mjs and the usage in cmd/help.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, SCHEMA } from '../src/store.mjs';
import * as Retention from '../src/retention.mjs';
import { storeStatus, statusNote } from '../src/migrate.mjs';
import { args, J, OUT, setJson, hdrs } from './cmd/common.mjs';
import { HELP } from './cmd/help.mjs';
import { sendCmd, demo, procureCmd, dataCmd } from './cmd/data.mjs';
import { calibrate } from './cmd/calibrate.mjs';
import { impactCmd } from './cmd/impact.mjs';
import { memtierCmd } from './cmd/memtier.mjs';
import { rca, pull, backtest, gameday, incidents, inject } from './cmd/incidents.mjs';
import { powerCmd, admitCmd } from './cmd/capacity.mjs';
import { shadowCmd } from './cmd/shadow.mjs';
import { whatifCmd } from './cmd/whatif.mjs';
import { qosCmd } from './cmd/qos.mjs';
import { availabilityCmd } from './cmd/availability.mjs';
import { evidenceCmd } from './cmd/evidence.mjs';
import { rolloutCmd, optimize } from './cmd/rollout.mjs';
import { goodputCmd, tuneCmd, sdcCmd } from './cmd/training.mjs';
import { tenantReportCmd } from './cmd/tenants.mjs';
import { kernelsCmd } from './cmd/kernels.mjs';
import { proofCmd } from './cmd/proof.mjs';
import { servingCmd } from './cmd/serving.mjs';
import { qualifyCmd } from './cmd/qualify.mjs';
import { tokenCmd, agentCmd, serve } from './cmd/server.mjs';
import { draCmd } from './cmd/dra.mjs';
import { draHealthCmd } from './cmd/dra-health.mjs';
import { draPoolsCmd } from './cmd/dra-pools.mjs';
import { nvsentinelCoverageCmd } from './cmd/nvsentinel-coverage.mjs';
import { recoveryCmd } from './cmd/recovery.mjs';
import { pullK8sCmd, k8sWatcherCmd } from './cmd/k8s.mjs';
import { disaggCmd } from './cmd/disagg.mjs';
import { logsCmd } from './cmd/logs.mjs';
import { queryCmd } from './cmd/query.mjs';
import { contractCmd } from './cmd/contract.mjs';
import { nvsentinelSelfcheckCmd } from './cmd/nvsentinel-selfcheck.mjs';

async function main() {
  const o = args(process.argv.slice(2));
  setJson(!!o.json);
  const [area, cmd, ...rest] = o._;
  if (!area || o.help || area === 'help') return console.log(HELP);
  hdrs(o);   // a malformed --header is a usage error before anything is read or pulled
  if (o['on-prem'] && process.env.FLEETOPS_EGRESS_ALLOW == null) process.env.FLEETOPS_EGRESS_ALLOW = typeof o['on-prem'] === 'string' ? o['on-prem'] : '';
  if (area === 'token') return tokenCmd(cmd, o);
  if (area === 'proof') return proofCmd(cmd, rest, o);   // ClusterProof evidence bundles: no store
  if (area === 'procure') return procureCmd(cmd, o);
  if (area === 'send') return sendCmd(o);
  if (area === 'cluster-watcher') return k8sWatcherCmd(o);   // sends to a hub: no store here
  if (area === 'dra') return draCmd([cmd, ...rest].filter(Boolean), o);
  if (area === 'nvsentinel-selfcheck') return nvsentinelSelfcheckCmd([cmd, ...rest].filter(Boolean), o);
  if (area === 'disagg') return disaggCmd([cmd, ...rest].filter(Boolean), o);
  if (area === 'nvsentinel-coverage') return nvsentinelCoverageCmd([cmd, ...rest].filter(Boolean), o);
  if (area === 'recovery') return recoveryCmd([cmd, ...rest].filter(Boolean), o);
  if (area === 'contract') return contractCmd(cmd, rest, o);   // ClusterProof contract files: no store
  if (area === 'dra-health') {
    // the store is optional: with it, the fleet's evidence is compared with what Kubernetes says
    if (!o.store || o.store === true) return draHealthCmd(null, [cmd, ...rest].filter(Boolean), o);
    if (!fs.existsSync(o.store)) throw new Error(`no store at ${o.store}`);
    return draHealthCmd(await openStore(o.store, { backend: o.backend && o.backend !== true ? o.backend : undefined }), [cmd, ...rest].filter(Boolean), o);
  }
  if (area === 'dra-pools') {
    // the store is optional: with it, each node's inventory is compared with what its DRA pools publish
    if (!o.store || o.store === true) return draPoolsCmd(null, [cmd, ...rest].filter(Boolean), o);
    if (!fs.existsSync(o.store)) throw new Error(`no store at ${o.store}`);
    return draPoolsCmd(await openStore(o.store, { backend: o.backend && o.backend !== true ? o.backend : undefined }), [cmd, ...rest].filter(Boolean), o);
  }
  if (area === 'logs' && o.files) return logsCmd(null, [cmd, ...rest].filter(Boolean), o);   // raw files: no store
  // data migrate opens a store in any format this code knows, even one a stopped migration left half done
  const migrating = area === 'data' && cmd === 'migrate';
  const store = await openStore(o.store && o.store !== true ? o.store : 'fleet-data', { backend: o.backend && o.backend !== true ? o.backend : undefined, allowMigrating: migrating });
  // the hourly rollup answers long lookbacks (root-cause "day before") when it exists
  if (!migrating && fs.existsSync(path.join(store.dir, 'rollup-3600', 'device'))) store.coarse = await Retention.rollupStore(store, 3600);
  if (store.meta && store.meta.schema < SCHEMA && !migrating) console.error(`note: ${statusNote(storeStatus(store.dir))}`);
  if (area === 'serve') return serve(store, o);
  if (area === 'query') return queryCmd(store, cmd, rest, o);
  if (area === 'logs') return logsCmd(store, [cmd, ...rest].filter(Boolean), o);
  if (area === 'qos') return qosCmd(store, [cmd, ...rest].filter(Boolean), o);
  if (area === 'availability') return availabilityCmd(store, o);
  if (area === 'calibrate') return calibrate(store, cmd, o);
  if (area === 'rca') return rca(store, cmd, o);
  if (area === 'optimize') return optimize(store, cmd, o);
  if (area === 'admit') return admitCmd(store, cmd, o);
  if (area === 'rollout') return rolloutCmd(store, cmd, o);
  if (area === 'shadow') return shadowCmd(store, cmd, rest, o);
  if (area === 'whatif') return whatifCmd(store, cmd, o);
  if (area === 'inject') return inject(store, cmd, o);
  if (area === 'incidents') return incidents(store, cmd, rest, o);
  if (area === 'backtest') return backtest(store, o);
  if (area === 'gameday') return gameday(store, cmd, o);
  if (area === 'pull' && cmd === 'k8s') return pullK8sCmd(store, o);
  if (area === 'pull') return pull(store, cmd, o);
  if (area === 'demo') return demo(store, o);
  if (area === 'agent') return agentCmd(store, cmd, o);
  if (area === 'goodput') return goodputCmd(store, o);
  if (area === 'tenant-report') return tenantReportCmd(store, o);
  if (area === 'sdc') return sdcCmd(store, o);
  if (area === 'kernels') return kernelsCmd(store, cmd, o);
  if (area === 'impact') return impactCmd(store, cmd, o);
  if (area === 'memtier') return memtierCmd(store, o);
  if (area === 'tune') return tuneCmd(store, cmd, o);
  if (area === 'serving') return servingCmd(store, cmd, o);
  if (area === 'qualify') return qualifyCmd(store, cmd, o);
  if (area === 'power') return powerCmd(store, cmd, o);
  if (area === 'evidence') return evidenceCmd(store, cmd, o);
  if (area !== 'data') throw new Error(`unknown command "${area}"\n\n${HELP}`);
  return dataCmd(store, cmd, rest, o);
}

const self = fileURLToPath(import.meta.url);
// realpath: npm installs bins as symlinks, so argv[1] is the link, not this file
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(self)) {
  main().then(() => { if (J && Object.keys(OUT).length) console.log(JSON.stringify(OUT, null, 1)); })
    .catch(e => { if (J) console.log(JSON.stringify({ error: e.message })); else console.error('error: ' + e.message); process.exit(e.exitCode === 2 ? 2 : 1); });
}
