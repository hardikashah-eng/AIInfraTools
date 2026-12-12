// fleetops CLI: nvsentinel-coverage (see ../fleetops.mjs for the entry point and dispatch)
import { objects, coverage, MONITOR } from '../../src/nvsentinel-coverage.mjs';
import { J, OUT, say, read, time, fmt } from './common.mjs';

const USAGE = 'fleetops nvsentinel-coverage FILE... [--at T] [--monitor REGEX] [--json]   (kubectl get nodes -o json; add kubectl get pods -A -o json to check the monitor pods)';

// fleetops nvsentinel-coverage FILE…: which GPU nodes NVSentinel's GPU health monitor actually watches
export function nvsentinelCoverageCmd(files, o) {
  if (!files.length) throw new Error(USAGE);
  const objs = { nodes: [], pods: [] };
  for (const f of files) { let x; try { x = objects(read(f)); } catch (e) { throw new Error(`${f}: ${e.message}`); } objs.nodes.push(...x.nodes); objs.pods.push(...x.pods); }
  if (!objs.nodes.length) throw new Error(`no Node in ${files.join(', ')}: ${USAGE}`);
  let monitor = MONITOR;
  if (o.monitor !== undefined) { if (o.monitor === true) throw new Error('--monitor takes a regular expression'); try { monitor = new RegExp(o.monitor); } catch (e) { throw new Error(`--monitor: ${e.message}`); } }
  const r = coverage(objs, { at: time(o.at), monitor });
  if (J) { OUT.nvsentinelCoverage = r; return; }
  const T = r.totals;
  say(`${T.gpuNodes} GPU node(s), ${T.gpus} GPU(s) at ${fmt(r.at)}: blind ${T.blind} (${T.blindGpus} GPU(s)${T.blindShare != null ? `, ${Math.round(T.blindShare * 100)}%` : ''}), at risk ${T.atRisk}, partial ${T.partial}, watched ${T.watched}, unverified ${T.unverified}`);
  say(r.checks.pods === 'checked' ? 'monitor pods: checked' : r.checks.pods === 'no-monitor-pods' ? 'monitor pods: none found among the pods given' : 'monitor pods: not checked (give kubectl get pods -A -o json too)');
  for (const n of r.nodes) say(`  ${n.node.padEnd(28)} ${n.status.padEnd(10)} ${String(n.gpus ?? '?').padStart(3)} GPU  ${(n.product || '').padEnd(26)} dcgm ${n.dcgm || '?'}${n.client ? `  client=${n.client}` : ''}${n.cordoned ? '  cordoned' : ''}`);
  say(r.findings.length ? '' : '\nno findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.id}${x.node ? ` ${x.node}` : ''}: ${x.message}\n         → ${x.action}`);
}
