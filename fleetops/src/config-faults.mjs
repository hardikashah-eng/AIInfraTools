// Root-cause rules for faults where nothing is broken: a version that doesn't match, a limit that is used up, a setting
// that is wrong. The GPUs pass every diagnostic, so without these rules the diagnosis blames the node or the tenant.
//
//   fabric-manager      NVIDIA's fabric manager has another version than the driver and doesn't start: no CUDA program
//                       runs on that NVSwitch node
//   quota-full          jobs fail for lack of space, and the limit that is used up: often the number of files, while
//                       df still shows free space
//   device-plugin       GPU nodes offer no GPUs to Kubernetes, and what its device plugin says or which change to it came first
//   health-check-limit  an automatic check took many nodes out at once after the check itself was changed
//
// Each rule gets rca.mjs' context `c` and returns a hypothesis or null, as the rules there do. They rest on records
// that the adapters write: log (fabric_manager_*, cuda_not_ready, no_space, quota_exceeded, gpus_not_offered,
// device_plugin_*, drained), quota, change, queue and inventory.

const H = 3600, DAY = 86400;
export const SPACE_CODES = new Set(['no_space', 'quota_exceeded']);
const PLUGIN_CHANGE = /device[ _-]?plugin|mig[ _-]?strategy|mig[ _-]?(?:manager|parted|config)|gpu[ _-]operator|time[ _-]?slicing/i;
const CHECK_CHANGE = /health[ _-]?check|\bnhc\b|node[ _-]?check/i;
const FULL = 0.99;                     // used up: within 1% of the limit (writes fail before a counter reads exactly full)
const changeText = ch => [ch.target, ch.summary, ch.field, ...(ch.files || [])].filter(Boolean).join(' ');
const names = (a, n = 6) => `${a.slice(0, n).join(', ')}${a.length > n ? ` and ${a.length - n} more` : ''}`;
const int = v => Math.round(v).toLocaleString('en-US');
const pct = (a, b) => `${Math.round(100 * a / b)}%`;
const size = b => { const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; let i = 0; while (b >= 1000 && i < 5) { b /= 1000; i++; } return `${b >= 100 || i === 0 ? Math.round(b) : b.toFixed(1)} ${u[i]}`; };
const latestBy = (rs, key) => { const m = new Map(); for (const r of rs) { const k = key(r), p = m.get(k); if (!p || p.t <= r.t) m.set(k, r); } return m; };
const isOut = state => /DRAIN|DOWN|FAIL/.test(state || '');

// Nodes out of service in the incident, [from − 2 h, to]. One that was back before the incident began is not part of it;
// one that came back during it is, or the incident could not be explained after the repair.
function drainedIn(store, from, to) {
  const out = latestBy(store.query('log', { from: from - 2 * H, to, where: l => l.code === 'drained' }), l => l.node);
  const back = store.query('inventory', { from: from - 2 * H, to: from, where: r => r.state != null && out.has(r.node) && !isOut(r.state) });
  return [...out.values()].filter(l => !back.some(r => r.node === l.node && r.t > l.t));
}
// { last, first } per node: its latest "offers no GPUs" record, and the first of the same spell (samples of the node that
// show its GPUs end a spell; a node whose plugin just died has both a sample and the record at one time)
function notOfferedIn(store, from, to) {
  const by = new Map(); for (const l of store.query('log', { from: from - 7 * DAY, to, where: l => l.code === 'gpus_not_offered' })) { if (!by.has(l.node)) by.set(l.node, []); by.get(l.node).push(l); }
  const fine = new Map(); for (const r of store.query('inventory', { from: from - 7 * DAY, to, where: r => r.source === 'kubernetes' && by.has(r.node) })) if (!by.get(r.node).some(l => l.t === r.t)) { if (!fine.has(r.node)) fine.set(r.node, []); fine.get(r.node).push(r.t); }
  return [...by].flatMap(([node, ls]) => {
    const last = ls[ls.length - 1], ok = fine.get(node) || [], before = Math.max(-Infinity, ...ok.filter(t => t < last.t));
    return last.t < from - 2 * H || ok.some(t => t > last.t && t <= from) ? [] : [{ last, first: ls.find(l => l.t > before) }];
  });
}

export function configFaultRules({ failedOf, nodesOf, affectedNodes, holdingGroup, isHardwareLog, ref, iso, clamp01, DIM_NAME }) {
  const sickNodes = c => new Map([...c.logs.filter(isHardwareLog).map(l => [l.node, `${l.code} at ${iso(l.t)}`]), ...c.health.filter(h => ['quarantined', 'rma'].includes(h.to)).map(h => [h.node, `${h.key} ${h.to}`])]);
  const jobOf = j => String(j.job).split('#')[0];

  return {
    'fabric-manager'(c) {
      if (c.inc.symptom !== 'job-failures' && !(c.inc.nodes || []).length) return null;
      const aff = affectedNodes(c), on = l => aff.has(l.node);
      // the service says it once, when it fails to start, which can be days before a job lands there
      const said = c.store.query('log', { from: c.from - 14 * DAY, to: c.to, where: l => String(l.code).startsWith('fabric_manager') && on(l) })
        .sort((a, b) => a.t - b.t || (a.code === 'fabric_manager_failed' ? -1 : 1));  // systemd's "failed" comes with the reason: the reason wins
      const atStart = latestBy(said.filter(l => l.t <= c.from), l => l.node), inWin = latestBy(said.filter(l => l.t > c.from && l.code !== 'fabric_manager_ok'), l => l.node);
      const bad = [...new Map([...atStart, ...inWin]).values()].filter(l => {
        if (l.code === 'fabric_manager_ok') return false;
        const v = c.versions.get(l.node);                         // the driver was changed to match before the incident
        return !(l.fabricManager && v && v.t > l.t && v.t <= c.from && v.v.driver === l.fabricManager);
      });
      const running = n => (atStart.get(n) || {}).code === 'fabric_manager_ok' && !inWin.has(n);
      const notReady = c.logsWin.filter(l => l.code === 'cuda_not_ready' && on(l) && !running(l.node));
      const nodes = [...new Set([...bad.map(l => l.node), ...notReady.map(l => l.node)])].sort();
      if (!nodes.length) return null;
      const f = c.inc.symptom === 'job-failures' ? failedOf(c) : [], here = f.filter(j => nodesOf(j).some(n => nodes.includes(n))), share = f.length ? here.length / f.length : 1;
      const mm = bad.find(l => l.fabricManager), hw = sickNodes(c), sick = nodes.filter(n => hw.has(n));
      const upd = mm && c.store.query('change', { from: c.from - 14 * DAY, to: c.to, where: ch => ch.kind === 'driver' && nodes.includes(ch.target) }).pop();
      return {
        cause: 'fabric-manager', title: mm ? `Fabric manager ${mm.fabricManager} does not match driver ${mm.driver} on ${names(nodes, 3)}` : bad.length ? `The fabric manager failed to start on ${names(nodes, 3)}` : `CUDA is not ready on ${names(nodes, 3)}: the fabric manager is probably not running`,
        score: clamp01(Math.min(0.97, (mm ? 0.65 : bad.length ? 0.5 : 0.35) + 0.22 * share + (bad.length && notReady.length ? 0.1 : 0)) - (sick.length ? 0.2 : 0)),
        evidence: [
          ...bad.slice(0, 3).map(l => ({ what: l.fabricManager ? `${l.node}: fabric manager ${l.fabricManager} refused to start with driver ${l.driver} at ${iso(l.t)}` : `${l.node}: nvidia-fabricmanager failed to start at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
          ...(notReady.length ? [{ what: `${notReady.length} "system not yet initialized" error(s) (CUDA 802) in job logs on ${names([...new Set(notReady.map(l => l.node))], 3)}`, refs: notReady.slice(0, 2).map(l => ref('log', l, { node: l.node, code: l.code })) }] : []),
          ...(f.length ? [{ what: `${here.length} of ${f.length} failed jobs ran there` }] : []),
          ...(upd ? [{ what: `${iso(upd.t)} driver change on ${upd.target}: ${upd.summary || ''}`, refs: [ref('change', upd, { id: upd.id, target: upd.target })] }] : []),
        ],
        against: [...(sick.length ? [`${sick[0]} also logged a hardware fault: ${hw.get(sick[0])}`] : []), ...(!bad.length ? ['no line from the fabric manager itself in the store (collect it with tools/collect.sh)'] : [])],
        verify: [`On ${nodes[0]}: systemctl status nvidia-fabricmanager, and nvidia-smi -q | grep -A2 Fabric (State should be Completed).`,
          `Install the fabric manager package of the driver's exact version${mm ? ` (${mm.driver})` : ''}, restart the service, and run a multi-GPU job before the node takes work again.`, 'Pin both packages together, so the next driver update moves both.'],
        likelyCause: 'infra', component: nodes[0], targets: { nodes, ...(mm ? { driver: mm.driver, fabricManager: mm.fabricManager } : {}) },
      };
    },

    'quota-full'(c) {
      if (c.inc.symptom !== 'job-failures') return null;
      const f = failedOf(c), failed = new Set(f.map(jobOf)), aff = affectedNodes(c);
      const errs = c.logsWin.filter(l => SPACE_CODES.has(l.code) && l.path !== '/dev/shm' && (l.job ? failed.has(jobOf(l)) : aff.has(l.node)));
      if (!errs.length) return null;
      const jobs = new Set(errs.filter(l => l.job).map(jobOf)), errNodes = new Set(errs.map(l => l.node));
      const hit = f.filter(j => jobs.size ? jobs.has(jobOf(j)) : nodesOf(j).some(n => errNodes.has(n)));
      const owners = new Set(hit.map(j => (c.jobMeta.get(jobOf(j)) || {}).owner).filter(Boolean));
      const paths = errs.map(l => l.path).filter(Boolean), under = fs => paths.some(p => fs === '/' || p === fs || p.startsWith(fs.replace(/\/$/, '') + '/'));
      const now = [...latestBy(c.store.query('quota', { from: c.from - DAY, to: c.to }), q => [q.scope === 'filesystem' ? q.node : '', q.fs, q.scope, q.id].join('|')).values()]
        .filter(q => (q.scope !== 'filesystem' || errNodes.has(q.node)) && (q.owner == null || !owners.size || owners.has(q.owner)));
      // a quota is theirs when it names their owner, or when it is the only one known where they write
      const theirs = q => q.scope === 'filesystem' || (q.owner != null && owners.has(q.owner)) || (paths.length > 0 && now.filter(x => x.fs === q.fs && x.scope !== 'filesystem').length === 1);
      // the file system a path is on is the longest mount point above it
      const on = paths.length ? now.filter(q => under(q.fs)) : now, depth = Math.max(0, ...on.map(q => q.fs.length)), here = paths.length ? on.filter(q => q.fs.length === depth) : on;
      const filesFull = q => q.filesLimit > 0 && q.filesUsed >= FULL * q.filesLimit, spaceFull = q => q.bytesLimit > 0 && q.bytesUsed >= FULL * q.bytesLimit;
      const used = here.filter(q => filesFull(q) || spaceFull(q)), unclear = used.filter(q => !theirs(q));
      const full = used.filter(theirs).sort((a, b) => (b.owner != null) - (a.owner != null) || (b.scope !== 'filesystem') - (a.scope !== 'filesystem'))[0];
      const share = f.length ? hit.length / f.length : 0, over = errs.some(l => l.code === 'quota_exceeded');
      const whose = full && (full.scope === 'filesystem' ? `${full.fs}${full.node ? ` on ${full.node}` : ''}` : `${full.scope} ${full.id ?? '?'}${full.owner && full.owner !== full.id ? ` (${full.owner})` : ''}'s quota on ${full.fs}`);
      const files = full && filesFull(full), limit = full && (files ? `${int(full.filesUsed)} of ${int(full.filesLimit)} files` : `${size(full.bytesUsed)} of ${size(full.bytesLimit)}`);
      const room = full && files && !spaceFull(full) && full.bytesLimit > 0 ? `, while only ${pct(full.bytesUsed, full.bytesLimit)} of the space is used` : '';
      const first = errs.slice().sort((a, b) => a.t - b.t)[0];
      return {
        cause: 'quota-full', title: full ? `${files ? 'No files left' : 'No space left'} in ${whose}: ${limit}${room}` : `Jobs fail for lack of ${over ? 'quota (space or number of files)' : 'space or files'}${paths.length ? ` under ${paths[0].split('/').slice(0, 3).join('/')}` : ''}`,
        score: clamp01((full ? 0.75 : 0.4) + 0.15 * share + (over ? 0.05 : 0) + (full && (full.owner != null || paths.length) ? 0.05 : 0) - (!full && here.length && !unclear.length ? 0.15 : 0)),
        evidence: [
          { what: `${errs.length} "${over ? 'Disk quota exceeded' : 'No space left on device'}" error(s) from ${jobs.size ? `${jobs.size} failed job(s)` : `${errNodes.size} node(s)`}${first.path ? `, first writing ${first.path}` : ''} at ${iso(first.t)}`, refs: errs.slice(0, 3).map(l => ref('log', l, { node: l.node, job: l.job, code: l.code })) },
          ...(full ? [{ what: `${whose}: ${limit}${room} at ${iso(full.t)}`, refs: [ref('quota', full, { fs: full.fs, scope: full.scope, id: full.id })] }] : []),
          { what: `${hit.length} of ${f.length} failed or retried jobs are theirs` },
        ],
        against: full ? [] : unclear.length ? [`${names(unclear.map(q => `${q.scope} ${q.id}`), 3)} ${unclear.length > 1 ? 'are' : 'is'} full on ${unclear[0].fs}, but the store doesn't say whose jobs count there (import lfs-quota with --owner)`] : here.length ? [`${here.map(q => `${q.scope === 'filesystem' ? q.fs : `${q.scope} ${q.id}`}`).slice(0, 2).join(' and ')} had room in the last numbers the store has: another limit, or it was freed since`] : ['no usage numbers in the store for where they write (import lfs-quota or df)'],
        verify: [full && full.scope === 'project' ? `lfs quota -p ${full.id} ${full.fs}: the files column against its limit, not only the space.` : `df -i and df -h on ${[...errNodes][0]}, and the project's own quota (lfs quota -p ID MOUNT): files as well as space.`,
          files ? 'Have the owner pack small files or delete old checkpoints, or raise the file limit; then the job can write its next checkpoint.' : 'Have the owner delete old checkpoints, or raise the limit; then the job can write its next checkpoint.', 'Alert on files used as well as space, at 90%.'],
        likelyCause: 'infra', component: full ? (full.id ?? full.fs) : undefined, targets: { jobs: [...jobs].sort(), owner: [...owners].sort()[0], ...(full ? { fs: full.fs, scope: full.scope, id: full.id, limit: files ? 'files' : 'space' } : {}) },
      };
    },

    'device-plugin'(c) {
      if (c.inc.symptom !== 'device') return null;
      const only = new Set(c.inc.nodes || []), gone = notOfferedIn(c.store, c.from, c.to).filter(g => !only.size || only.has(g.last.node));
      if (!gone.length) return null;
      const nodes = gone.map(g => g.last.node).sort(), set = new Set(nodes), since = Math.min(...gone.map(g => g.first.t));
      const said = c.logs.filter(l => set.has(l.node) && /^device_plugin_/.test(l.code)), last = latestBy(said.filter(l => l.code !== 'device_plugin_no_devices'), l => l.node);
      const config = [...last.values()].filter(l => l.code === 'device_plugin_config'), noDriver = [...last.values()].filter(l => l.code === 'device_plugin_no_driver'), none = said.filter(l => l.code === 'device_plugin_no_devices');
      // the plugin reads its settings when it starts, so the change can be days older than the first node that lost its GPUs
      const changes = c.store.query('change', { from: since - 7 * DAY, to: since + 300, where: ch => PLUGIN_CHANGE.test(changeText(ch)) }).sort((a, b) => b.t - a.t), ch = changes[0];
      const hw = sickNodes(c), sick = nodes.filter(n => hw.has(n)), waiting = c.store.query('queue', { from: c.from - DAY, to: c.to, where: q => !q.end || q.end > c.from });
      const inv = [...latestBy(c.store.query('inventory', { from: c.from - DAY, to: c.to, where: r => r.source === 'kubernetes' }), r => r.node).values()], others = inv.filter(r => !set.has(r.node)).length;
      const missing = gone.reduce((t, g) => t + (g.last.expected || 0), 0);
      const why = config.length ? 'the device plugin refuses its settings' : ch ? `after "${ch.summary || ch.id || ch.target}"` : noDriver.length ? 'the device plugin cannot reach the driver' : 'the device plugin offers none';
      return {
        cause: 'device-plugin', title: `${nodes.length} GPU node(s) offer no GPUs to Kubernetes: ${why}`,
        score: clamp01(0.4 + (config.length ? 0.35 : 0) + (ch ? (since - ch.t <= DAY ? 0.35 : 0.25) : 0) + (none.length ? 0.1 : 0) + (waiting.length ? 0.05 : 0) - (noDriver.length && !config.length ? 0.1 : 0) - 0.35 * sick.length / nodes.length),
        evidence: [
          { what: `${names(nodes)}: Ready and schedulable, with 0${missing ? ` of ${missing}` : ''} GPUs allocatable since ${iso(since)}`, refs: gone.slice(0, 3).map(g => ref('log', g.last, { node: g.last.node, code: g.last.code })) },
          ...config.slice(0, 2).map(l => ({ what: `${l.node}'s plugin at ${iso(l.t)}: ${l.msg.replace(/^.*?\.go:\d+\]\s*/, '').slice(0, 160)}`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
          ...noDriver.slice(0, 2).map(l => ({ what: `${l.node}'s plugin could not initialize NVML at ${iso(l.t)}: the driver or the container toolkit, not the plugin's settings`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
          ...(none.length ? [{ what: `"No devices found" from the plugin on ${new Set(none.map(l => l.node)).size} of them` }] : []),
          ...(ch ? [{ what: `${iso(ch.t)} ${ch.kind} on ${ch.target}: ${ch.summary || ''}${ch.by ? ` (by ${ch.by})` : ''}, before the first of them lost its GPUs`, refs: [ref('change', ch, { id: ch.id, target: ch.target })] }] : []),
          ...(ch && others ? [{ what: `${others} other node(s) still offer theirs; the plugin reads its settings at start, so they could lose them at its next restart` }] : []),
          ...(waiting.length ? [{ what: `${new Set(waiting.map(q => q.pod)).size} pod(s) waiting for GPUs`, refs: waiting.slice(0, 2).map(q => ref('queue', q, { pod: q.pod })) }] : []),
        ],
        against: [...(sick.length ? [`hardware faults on ${names(sick, 3)}: ${hw.get(sick[0])}`] : []), ...(!config.length && !ch && !noDriver.length ? ['nothing in the store says why: no plugin log and no change to it'] : [])],
        verify: [`kubectl logs of the device plugin pod on ${nodes[0]}: does it register nvidia.com/gpu, and which settings did it load?`, ch ? `Undo ${ch.id || 'the change'}, restart the plugin on one of these nodes, and check its allocatable GPUs; then the rest.` : 'Compare its settings with the plugin on a node that still offers its GPUs; restart the plugin on one node.'],
        likelyCause: 'infra', component: nodes[0], targets: { nodes, ...(ch ? { change: { id: ch.id, kind: ch.kind, target: ch.target, summary: ch.summary } } : {}) },
      };
    },

    'health-check-limit'(c) {
      if (c.inc.symptom !== 'device') return null;
      const only = new Set(c.inc.nodes || []), out = drainedIn(c.store, c.from, c.to).filter(l => l.check && (!only.size || only.has(l.node)));
      const byCheck = new Map(); for (const l of out) { const k = `${l.check}|${l.key}|${l.limit ?? ''}`; if (!byCheck.has(k)) byCheck.set(k, []); byCheck.get(k).push(l); }
      const g = [...byCheck.values()].sort((a, b) => b.length - a.length)[0];
      if (!g || g.length < 3) return null;
      const nodes = g.map(l => l.node).sort(), first = Math.min(...g.map(l => l.t)), { check, limit } = g[0];
      const hw = sickNodes(c), keep = nodes.filter(n => hw.has(n)), good = nodes.filter(n => !hw.has(n));
      if (good.length < 2 || good.length < keep.length) return null;  // most of them have a fault of their own: the check is right
      const ch = c.store.query('change', { from: first - 6 * H, to: first + 300, where: x => CHECK_CHANGE.test(changeText(x)) }).pop();
      const vals = g.map(l => l.value).filter(Number.isFinite), same = vals.length === g.length && new Set(vals).size === 1;
      const spread = vals.length >= 3 && new Set(vals).size > 1, names1 = limit != null && ch && new RegExp(`(^|[^\\d.])${String(limit).replace('.', '\\.')}([^\\d.]|$)`).test(`${ch.summary || ''} ${ch.to ?? ''}`);
      // the same reading on nodes behind one switch, rack or PDU can be a real loss they share
      const shared = holdingGroup(c, new Set(nodes)), together = Math.max(...g.map(l => l.t)) - first <= H;
      return {
        cause: 'health-check-limit', title: `${check} took ${nodes.length} nodes out${limit != null ? ` at a limit of ${limit}` : ''}${ch ? ', right after the check was changed' : ''}; ${good.length} of them show no fault`,
        score: clamp01(ch ? 0.65 + (same ? 0.1 : 0) + (names1 ? 0.1 : 0) + (together ? 0.05 : 0) - (spread ? 0.05 : 0) - (shared ? 0.1 : 0) - 0.2 * keep.length / g.length : 0.3 + (same ? 0.1 : 0) - (shared ? 0.15 : 0)),
        evidence: [
          { what: `${names(nodes)} drained by ${check} from ${iso(first)}: "${g[0].msg}"`, refs: g.slice(0, 3).map(l => ref('log', l, { node: l.node, code: l.code })) },
          ...(ch ? [{ what: `${iso(ch.t)} ${ch.kind} on ${ch.target}: ${ch.summary || ''}${ch.by ? ` (by ${ch.by})` : ''}, ${Math.max(0, Math.round((first - ch.t) / 60))} min before the first drain`, refs: [ref('change', ch, { id: ch.id, target: ch.target })] }] : []),
          ...(same ? [{ what: `all ${g.length} measured the same value, ${vals[0]}${limit != null ? ` against a limit of ${limit}` : ''}: that is how they are built or set, not ${g.length} faults at once` }] : []),
          { what: `${good.length} of them have no hardware fault in the logs and no gpu-health event in the last day` },
          ...keep.slice(0, 3).map(n => ({ what: `${n} has a fault of its own (${hw.get(n)}): keep it out whatever the limit says` })),
        ],
        against: [...(!ch ? ['no change to the check is recorded: the nodes may really have lost what it measures'] : []), ...(shared ? [`they all sit behind ${DIM_NAME[shared.dim]} ${shared.name}, which could have lowered the reading for all of them`] : [])],
        verify: [`Compare the value on ${good[0]} now with the day before${ch ? ', and with the limit before the change' : ''}.`, `${ch ? `Undo ${ch.id || 'the change'}` : 'Correct the limit'}, run the check by hand on ${good[0]}, then return the ${good.length} good nodes.${keep.length ? ` Leave ${names(keep, 3)} out for repair.` : ''}`, 'Run a changed check in report-only mode on a few nodes first.'],
        likelyCause: 'infra', component: ch ? (ch.id || ch.target) : check, targets: { check, limit, nodes: good, keepOut: keep, ...(ch ? { change: { id: ch.id, kind: ch.kind, target: ch.target, summary: ch.summary } } : {}) },
      };
    },
  };
}

// Nodes that left service without a hardware fault saying so: `minNodes` taken out by the same automatic check within
// an hour of each other, or GPU nodes that offer Kubernetes no GPUs (two nodes, or one for ten minutes: a restarting
// plugin reads 0 for a moment). Nodes a person drained are not an incident. → incidents, symptom `device`
export function detectNodesOut(store, { from, to, minNodes = 3, settleS = 600 } = {}) {
  const out = [], end = to ?? Infinity, iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
  const add = (what, nodes, t0, t1, alarmAt) => out.push({ symptom: 'device', what, nodes: [...new Set(nodes)].sort(), from: t0, to: Math.min(end, t1 + H), alarmAt, method: 'nodes-out', id: `device:${what.replace(/\W+/g, '-')}@${iso(t0)}` });
  const byCheck = new Map();
  for (const l of store.query('log', { from, to, where: l => l.code === 'drained' && l.check })) { const k = `${l.check}|${l.key}`; if (!byCheck.has(k)) byCheck.set(k, []); byCheck.get(k).push(l); }
  for (const ls of byCheck.values()) {
    let run = [];
    for (const l of [...ls, null]) {
      if (l && (!run.length || l.t - run[run.length - 1].t <= H)) { run.push(l); continue; }
      const nodes = new Set(run.map(x => x.node));
      if (nodes.size >= minNodes) { const seen = new Set(); add(`drained by ${run[0].check}`, [...nodes], run[0].t, run[run.length - 1].t, run.find(x => seen.add(x.node).size >= minNodes).t); }
      run = l ? [l] : [];
    }
  }
  const per = new Map();
  for (const l of store.query('log', { from, to, where: l => l.code === 'gpus_not_offered' })) { const p = per.get(l.node); if (p) p.last = l.t; else per.set(l.node, { node: l.node, first: l.t, last: l.t }); }
  const gone = [...per.values()], lasting = gone.filter(g => g.last - g.first >= settleS), use = gone.length >= 2 ? gone : lasting;
  if (use.length) add('no GPUs offered', use.map(g => g.node), Math.min(...use.map(g => g.first)), Math.max(...use.map(g => g.last)), use.map(g => g.first).sort((a, b) => a - b)[Math.min(1, use.length - 1)]);
  return out;
}
