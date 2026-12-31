// amd-operator: the AMD GPU Operator's DeviceConfigs, the Device Metrics Exporter config each one loads, and the nodes
// each one selects, against what the operator's v1.4.1 to v1.5.1 releases and the exporter's v1.5.x releases refuse or
// leave blind. A DeviceConfig the operator rejects, a DRA driver that stops advertising GPUs after a driver upgrade, or
// a remediation workflow whose fault source is switched off all look healthy from the outside until a GPU is needed.
//
// Sources, one per rule (AMD Instinct documentation, main branch):
//   GPU Operator release notes  v1.5.0: DRA driver support, mutually exclusive with the device plugin; Auto Node
//                                       Remediation (Argo Workflows v4.0.3); KMM, NPD.
//                               v1.5.1: MI350P and Radeon AI; "DRA driver requires v1.0.1+ with amdgpu driver 6.19.14 /
//                                       release 31.40 and later"; ANR not fully validated on MI350P and Radeon AI.
//                               v1.4.1: from ROCm 7.1 the amdgpu version is independent (30.20 for ROCm 7.1); use it.
//   DRA driver page             spec.draDriver.enable; Kubernetes 1.32+ with the DynamicResourceAllocation gate.
//   Auto remediation page       spec.remediationWorkflow; bare metal only; DME is the source of in-band RAS errors.
//   Device Metrics Exporter     v1.5.0: KFD_PROCESS_ID off by default; HealthService.PollingRate 30s..24h.
//                               v1.5.4: high-resolution mode: AFID errors and in-band RAS / CPER health checks
//                                       unavailable. v1.5.5: FastPeriodMs 1, 10 or 100 (MI3xx, SPX, bare metal);
//                                       SlowPeriodSecs deprecated, no effect. Driver 31.60 + profiler on MI350P (#721).
// Read-only: it reads files and contacts nothing.
import { parseYamlDocs } from './yaml.mjs';
import { UsageError } from './metrics-lint.mjs';

const OP = 'https://instinct.docs.amd.com/projects/gpu-operator/en/main/releasenotes.html';
export const SOURCES = {
  operator: OP,
  dra: 'https://instinct.docs.amd.com/projects/gpu-operator/en/main/dra/dra-driver.html',
  anr: 'https://instinct.docs.amd.com/projects/gpu-operator/en/main/autoremediation/auto-remediation.html',
  reference: 'https://instinct.docs.amd.com/projects/gpu-operator/en/main/fulldeviceconfig.html',
  exporter: 'https://instinct.docs.amd.com/projects/device-metrics-exporter/en/main/_sources/releasenotes.md',
};
const PRODUCT_LABEL = 'amd.com/gpu.product-name';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const get = (o, p) => p.split('.').reduce((x, k) => (record(x) ? x[k] : undefined), o);

// ---- versions ----------------------------------------------------------------------------------------------------
const nums = v => { const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v ?? '').trim()); return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
// an image's tag as a version: rocm/k8s-gpu-dra-driver:v1.0.1 → [1,0,1]; latest, no tag, a digest → null
export function tagVersion(image) {
  if (typeof image !== 'string') return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const t = at.slice(colon + 1);
  return /^v?\d+\.\d+/.test(t) ? nums(t) : null;
}
// spec.driver.version: an amdgpu release (30.20.1, 31.40) or, the scheme before ROCm 7.1, a ROCm version (6.4.1)
export function driverScheme(v) {
  const n = nums(v);
  if (!n) return { kind: 'unknown', n: null };
  if (n[0] >= 30) return { kind: 'amdgpu', n };
  return { kind: 'rocm', n };
}
// "30s", "5m", "1h", "1d", "23h10m15s" → seconds; anything else → null
export function durationS(s) {
  if (typeof s !== 'string' || !/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(s.trim())) return null;
  const unit = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 };
  let t = 0;
  for (const m of s.trim().matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) t += Number(m[1]) * unit[m[2]];
  return t;
}
const kubeVersion = v => { const n = nums(String(v ?? '').replace(/^v/, '')); return n; };
const show = n => n.slice(0, 3).join('.');

// ---- inputs ------------------------------------------------------------------------------------------------------
const isDeviceConfig = d => record(d) && d.kind === 'DeviceConfig' && typeof d.apiVersion === 'string' && /^amd\.com\//.test(d.apiVersion);
const isExporterConfig = d => record(d) && (record(d.GPUConfig) || record(d.CommonConfig) || record(d.HealthService));
const nameOf = d => (record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : '?');
const nsOf = d => (record(d.metadata) && typeof d.metadata.namespace === 'string' ? d.metadata.namespace : null);

export function readFiles(files) {
  const out = { deviceConfigs: [], exporterConfigs: [], nodes: [] };
  for (const { file, text } of files) {
    const t = String(text).replace(/^\uFEFF/, '').trim();
    if (!t) throw new UsageError(`${file}: empty`);
    let docs;
    try { docs = t[0] === '{' || t[0] === '[' ? [JSON.parse(t)] : parseYamlDocs(t); } catch (e) { throw new UsageError(`${file}: not JSON or YAML (${e.message})`); }
    const items = docs.flatMap(d => (record(d) && Array.isArray(d.items) && /List$/.test(String(d.kind)) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
    let n = 0;
    for (const d of items) {
      if (isDeviceConfig(d)) { out.deviceConfigs.push({ file, name: nameOf(d), namespace: nsOf(d), doc: d }); n++; continue; }
      if (d.kind === 'Node') {
        const labels = record(d.metadata) && record(d.metadata.labels) ? d.metadata.labels : {};
        out.nodes.push({ name: nameOf(d), labels, kubelet: get(d, 'status.nodeInfo.kubeletVersion') ?? null }); n++; continue;
      }
      if (d.kind === 'ConfigMap' && record(d.data)) {
        for (const [k, v] of Object.entries(d.data)) {
          if (typeof v !== 'string' || !/^\s*\{/.test(v)) continue;
          let x;
          try { x = JSON.parse(v); } catch (e) { throw new UsageError(`${file}: ConfigMap ${nameOf(d)} ${k} is not JSON (${e.message})`); }
          if (isExporterConfig(x)) { out.exporterConfigs.push({ file, name: nameOf(d), namespace: nsOf(d), key: k, doc: x }); n++; }
        }
        continue;
      }
      if (isExporterConfig(d)) { out.exporterConfigs.push({ file, name: null, namespace: null, key: null, doc: d }); n++; }
    }
    if (!n) throw new UsageError(`${file}: no DeviceConfig (amd.com/*), Device Metrics Exporter config (GPUConfig, CommonConfig or HealthService, as a file or in a ConfigMap) or Node`);
  }
  return out;
}

// ---- checks ------------------------------------------------------------------------------------------------------
const selects = (sel, labels) => !record(sel) || Object.entries(sel).every(([k, v]) => labels[k] !== undefined && String(labels[k]) === String(v));
const product = n => String(n.labels[PRODUCT_LABEL] ?? '');
const isMi350p = n => /MI350P/i.test(product(n));
const isRadeon = n => /Radeon/i.test(product(n));
const isMi3xx = n => /MI3\d\d/i.test(product(n));
const highRes = cfg => {
  const h = get(cfg, 'CommonConfig.HighResolution');
  return record(h) && h.Enable !== false && h.Enabled !== false && (h.FastPeriodMs !== undefined || h.FastPeriodSecs !== undefined || h.Enable === true || h.Enabled === true) ? h : null;
};
const profilerOff = cfg => { const p = cfg.ProfilerMetrics ?? get(cfg, 'GPUConfig.ProfilerMetrics'); return record(p) && p.all === false; };

export function amdOperator({ files = [], k8sVersion = null } = {}) {
  if (!files.length) throw new UsageError('give one or more DeviceConfig, exporter config or Node files');
  const kv = k8sVersion === null ? null : kubeVersion(k8sVersion);
  if (k8sVersion !== null && !kv) throw new UsageError(`--k8s-version takes a Kubernetes version such as 1.33 (got ${JSON.stringify(String(k8sVersion))})`);
  const { deviceConfigs, exporterConfigs, nodes } = readFiles(files);
  const findings = [];
  const add = (rule, severity, where, setting, message, fix, url) => findings.push({ rule, severity, where, setting, message, fix, url });
  const linked = new Set();

  const units = deviceConfigs.map(dc => {
    const s = record(dc.doc.spec) ? dc.doc.spec : {};
    const sel = record(s.selector) ? (record(s.selector.matchLabels) ? s.selector.matchLabels : s.selector) : null;
    const mine = nodes.filter(n => selects(sel, n.labels));
    const cfgName = get(s, 'metricsExporter.config.name');
    const exporterOn = get(s, 'metricsExporter.enable') === true;
    const cfgs = exporterConfigs.filter(c => c.name !== null && c.name === cfgName && (c.namespace === null || dc.namespace === null || c.namespace === dc.namespace));
    cfgs.forEach(c => linked.add(c));
    return { dc, s, sel, nodes: mine, exporterOn, cfgName: typeof cfgName === 'string' ? cfgName : null, cfgs };
  });

  for (const u of units) {
    const where = `DeviceConfig ${u.dc.name}`;
    const { s } = u;
    const dra = get(s, 'draDriver.enable') === true;
    const plugin = get(s, 'devicePlugin.enableDevicePlugin');
    const driverOn = get(s, 'driver.enable') === true;
    const dv = get(s, 'driver.version');
    const scheme = dv !== undefined && dv !== null ? driverScheme(dv) : { kind: 'none', n: null };
    const anr = get(s, 'remediationWorkflow.enable') === true;

    // the operator rejects the DRA driver and the device plugin together
    if (dra && plugin === true) add('dra-with-device-plugin', 'error', where, 'draDriver.enable: true, devicePlugin.enableDevicePlugin: true',
      'The DRA driver and the device plugin cannot be enabled on the same DeviceConfig; the operator validates this and rejects the configuration (GPU Operator v1.5.0).',
      'Set spec.devicePlugin.enableDevicePlugin: false before enabling the DRA driver (the DRA page\'s migration steps), or keep the device plugin and leave draDriver.enable false.', SOURCES.dra);
    else if (dra && plugin === undefined) add('dra-with-device-plugin', 'warning', where, 'draDriver.enable: true, devicePlugin.enableDevicePlugin unset',
      'The DRA driver and the device plugin cannot be enabled on the same DeviceConfig, and this one does not turn the device plugin off; the reference DeviceConfig enables it.',
      'Set spec.devicePlugin.enableDevicePlugin: false explicitly.', SOURCES.dra);

    // DRA driver v1.0.1+ with amdgpu 6.19.14 / release 31.40 and later
    if (dra) {
      const img = get(s, 'draDriver.image');
      const tv = tagVersion(img);
      const newDriver = scheme.kind === 'amdgpu' && vcmp(scheme.n, [31, 40, 0]) >= 0;
      if (tv && vcmp(tv, [1, 0, 1]) < 0) {
        if (newDriver && driverOn) add('dra-driver-too-old', 'error', where, `draDriver.image ${img}, driver.version ${dv}`,
          `The DRA driver needs v1.0.1 or later with amdgpu 6.19.14 / release 31.40 and later (GPU Operator v1.5.1): a driver version-reporting change stops earlier DRA drivers from advertising GPUs. This DeviceConfig installs ${dv} with DRA driver ${show(tv)}, so its nodes publish no GPUs to claim.`,
          'Pin spec.draDriver.image to v1.0.1 or later before (or with) the driver upgrade.', OP);
        else add('dra-driver-too-old', 'warning', where, `draDriver.image ${img}${driverOn ? `, driver.version ${dv ?? 'unset'}` : ', driver not managed by the operator'}`,
          `DRA driver ${show(tv)} stops advertising GPUs once the nodes run amdgpu 6.19.14 / release 31.40 or later (GPU Operator v1.5.1). ${driverOn ? 'The driver version here is older or unknown' : 'The nodes run a driver the operator does not install, so its version is not in this file'}; the next driver upgrade breaks it.`,
          'Pin spec.draDriver.image to v1.0.1 or later.', OP);
      } else if (!tv) add('dra-driver-unpinned', newDriver ? 'warning' : 'info', where, `draDriver.image ${img ?? '(unset: rocm/k8s-gpu-dra-driver:latest)'}`,
        'The DRA driver image is not pinned to a version (the reference default is :latest). With amdgpu 6.19.14 / release 31.40 and later it must be v1.0.1 or later (GPU Operator v1.5.1), and a moving tag cannot show that.',
        'Pin spec.draDriver.image to a version, v1.0.1 or later.', OP);

      // Kubernetes 1.32+, with the DynamicResourceAllocation gate on 1.32 and 1.33
      const kubelets = u.nodes.map(n => kubeVersion(String(n.kubelet ?? '').replace(/^v/, ''))).filter(Boolean);
      const k = kv ?? (kubelets.length ? kubelets.reduce((a, b) => (vcmp(a, b) <= 0 ? a : b)) : null);
      const from = kv ? '--k8s-version' : 'the oldest selected node\'s kubelet';
      if (k && vcmp(k, [1, 32, 0]) < 0) add('dra-kubernetes', 'error', where, `Kubernetes ${k[0]}.${k[1]} (${from})`,
        'The AMD DRA driver needs Kubernetes 1.32 or later with the DynamicResourceAllocation feature gate.', 'Upgrade the cluster to 1.32 or later before enabling the DRA driver, or keep the device plugin.', SOURCES.dra);
      else if (k && vcmp(k, [1, 34, 0]) < 0) add('dra-kubernetes', 'info', where, `Kubernetes ${k[0]}.${k[1]} (${from})`,
        'On Kubernetes 1.32 and 1.33 the AMD DRA driver needs the DynamicResourceAllocation feature gate on.', 'Check that the gate is on for the API server, scheduler, controller manager and kubelets.', SOURCES.dra);
    }

    // from ROCm 7.1 the operator takes the amdgpu version, not the ROCm version
    if (driverOn && scheme.kind === 'rocm' && vcmp(scheme.n, [7, 1, 0]) >= 0) add('driver-version-scheme', 'error', where, `driver.version ${dv}`,
      `From ROCm 7.1 the amdgpu driver version is independent of ROCm's, and the operator takes the amdgpu version (for example 30.20 for ROCm 7.1) (GPU Operator v1.4.1). ${dv} reads as a ROCm version, which is no amdgpu release.`,
      'Set spec.driver.version to the amdgpu version that ships with that ROCm release (30.20 for ROCm 7.1).', OP);

    // Auto Node Remediation
    if (anr) {
      const shaky = u.nodes.filter(n => isMi350p(n) || isRadeon(n));
      if (shaky.length) add('anr-unvalidated-platform', 'warning', where, `remediationWorkflow.enable: true on ${shaky.length} node${shaky.length === 1 ? '' : 's'} (${[...new Set(shaky.map(product))].join(', ')})`,
        'Auto Node Remediation is not fully validated on MI350P and Radeon AI platforms in the v1.5.1 beta (GPU Operator v1.5.1 known limitations). A drain, reboot or test on these nodes may not do what it does on MI300-series nodes.',
        'Leave remediation workflows to a person on these nodes (a separate DeviceConfig selecting them with remediationWorkflow.enable: false, or autoStartWorkflow: false), until a release validates them.', OP);
      const hr = u.cfgs.filter(c => highRes(c.doc));
      if (hr.length) add('anr-high-resolution', 'error', where, `remediationWorkflow.enable: true; ${hr.map(c => `ConfigMap ${c.name} CommonConfig.HighResolution`).join(', ')}`,
        'Auto Node Remediation acts on node conditions that the Device Metrics Exporter raises, and the exporter is the source of in-band RAS errors. In high-resolution mode the exporter has no AFID errors and no in-band RAS / CPER health checks (exporter v1.5.4 known issues), so the faults remediation exists for never reach it.',
        'Turn high-resolution mode off on the nodes remediation watches, or keep it for a separate set of profiling nodes.', SOURCES.exporter);
      add('anr-requirements', 'info', where, 'remediationWorkflow.enable: true',
        'Auto Node Remediation supports bare metal deployments only (VM-based support is coming), runs on Argo Workflows v4.0.3 (the operator chart installs it unless remediation.installCRDs=false) and needs Node Problem Detector running with the amd-gpu-unhealthy:NoSchedule toleration.',
        'Check that these nodes are bare metal, that the Argo Workflows the chart uses is v4.0.3, and that NPD runs on them.', SOURCES.anr);
    }

    // the exporter config this DeviceConfig loads
    if (u.exporterOn && u.cfgName && !u.cfgs.length) add('exporter-config-not-given', 'info', where, `metricsExporter.config.name ${u.cfgName}`,
      `The exporter loads ConfigMap ${u.cfgName}, which was not given, so its settings are not checked.`, `Add it: kubectl get configmap ${u.cfgName} -n <namespace> -o yaml.`, SOURCES.reference);
    const ev = tagVersion(get(s, 'metricsExporter.image'));
    if (u.exporterOn && ev && vcmp(ev, [1, 5, 0]) < 0) {
      const labels = u.cfgs.flatMap(c => [].concat(get(c.doc, 'GPUConfig.Labels') ?? []).map(String));
      if (!labels.some(l => /^KFD_PROCESS_ID$/i.test(l))) add('exporter-kfd-label', 'warning', where, `metricsExporter.image ${get(s, 'metricsExporter.image')}${u.cfgs.length ? '' : ' (config not given)'}`,
        'From Device Metrics Exporter v1.5.0 the KFD_PROCESS_ID label is off by default. Upgrading this exporter drops it from every series unless the config lists it, and per-process panels, recording rules and alerts that group by kfd_process_id go empty without an error.',
        'Add KFD_PROCESS_ID to GPUConfig.Labels before the upgrade if anything reads it.', SOURCES.exporter);
    }
    // driver 31.60 with profiler metrics on MI350P
    if (scheme.kind === 'amdgpu' && scheme.n[0] === 31 && scheme.n[1] === 60 && u.nodes.some(isMi350p) && !u.cfgs.some(c => profilerOff(c.doc)))
      add('profiler-mi350p-driver', 'warning', where, `driver.version ${dv} on MI350P`,
        'With amdgpu driver 31.60, the exporter\'s profiler metrics on MI350P can cause memory access faults (exporter v1.5.4 known issue, ROCm/device-metrics-exporter#721); 31.50 is not affected.',
        'Turn the profiler metrics off ("ProfilerMetrics": {"all": false}) on MI350P nodes, or stay on 31.50 until a fix.', SOURCES.exporter);
  }

  // every exporter config: its own settings
  for (const c of exporterConfigs) {
    const where = c.name ? `ConfigMap ${c.name}${c.key ? ` ${c.key}` : ''}` : `exporter config ${c.file}`;
    const users = units.filter(u => u.cfgs.includes(c));
    const ns = users.length ? users.flatMap(u => u.nodes) : nodes;
    const h = get(c.doc, 'CommonConfig.HighResolution');
    if (record(h)) {
      if (h.SlowPeriodSecs !== undefined) add('exporter-slow-period', 'warning', where, `CommonConfig.HighResolution.SlowPeriodSecs ${h.SlowPeriodSecs}`,
        'From Device Metrics Exporter v1.5.5 SlowPeriodSecs is deprecated and has no effect.', 'Remove it.', SOURCES.exporter);
      if (h.FastPeriodMs !== undefined && ![1, 10, 100].includes(Number(h.FastPeriodMs))) add('exporter-fast-period', 'error', where, `CommonConfig.HighResolution.FastPeriodMs ${h.FastPeriodMs}`,
        'FastPeriodMs accepts 1, 10 or 100 (Device Metrics Exporter v1.5.5).', 'Use 1, 10 or 100, or FastPeriodSecs for a period of a second or more.', SOURCES.exporter);
      if (h.FastPeriodSecs !== undefined && !(Number(h.FastPeriodSecs) >= 1 && Number(h.FastPeriodSecs) <= 60)) add('exporter-fast-period', 'error', where, `CommonConfig.HighResolution.FastPeriodSecs ${h.FastPeriodSecs}`,
        'FastPeriodSecs takes 1 to 60 seconds (Device Metrics Exporter v1.5.4).', 'Use a value from 1 to 60, or FastPeriodMs for sub-second power telemetry.', SOURCES.exporter);
      const other = ns.filter(n => product(n) && !isMi3xx(n));
      if (highRes(c.doc) && h.FastPeriodMs !== undefined && other.length) add('exporter-high-res-platform', 'warning', where, `FastPeriodMs on ${[...new Set(other.map(product))].join(', ')}`,
        'Sub-second power telemetry (FastPeriodMs, a preview in v1.5.5) is supported on MI3xx GPUs in SPX mode on bare metal only. These nodes are not MI3xx.', 'Keep FastPeriodMs to MI3xx nodes with a separate exporter config.', SOURCES.exporter);
      if (highRes(c.doc) && !users.some(u => get(u.s, 'remediationWorkflow.enable') === true)) add('exporter-high-res-health', 'info', where, 'CommonConfig.HighResolution',
        'In high-resolution mode the exporter has no AFID errors and no in-band RAS / CPER health checks (Device Metrics Exporter v1.5.4 known issues): GPU health from this exporter is partial on these nodes.', 'Use high-resolution mode on profiling nodes, not on nodes whose health you alert on.', SOURCES.exporter);
    }
    const pr = get(c.doc, 'CommonConfig.HealthService.PollingRate') ?? get(c.doc, 'HealthService.PollingRate');
    if (pr !== undefined) {
      const secs = durationS(String(pr));
      if (secs === null || secs < 30 || secs > 86400) add('exporter-polling-rate', 'error', where, `HealthService.PollingRate ${pr}`,
        `HealthService.PollingRate takes a duration from 30s to 24h, such as 30s, 5m or 1h (Device Metrics Exporter v1.5.0). ${secs === null ? `${JSON.stringify(String(pr))} is not a duration.` : `${pr} is outside it.`}`,
        'Use a duration from 30s to 24h; 30s is the default.', SOURCES.exporter);
    }
  }

  const rank = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.where.localeCompare(b.where));
  const count = sev => findings.filter(f => f.severity === sev).length;
  return {
    kind: 'gpu-health.amd-operator', version: 1,
    summary: { deviceConfigs: deviceConfigs.length, exporterConfigs: exporterConfigs.length, nodes: nodes.length, errors: count('error'), warnings: count('warning'), infos: count('info'), ok: count('error') === 0 },
    deviceConfigs: units.map(u => ({ name: u.dc.name, namespace: u.dc.namespace, file: u.dc.file, selector: u.sel, nodes: u.nodes.map(n => n.name),
      products: [...new Set(u.nodes.map(product).filter(Boolean))], driver: { enable: get(u.s, 'driver.enable') === true, version: get(u.s, 'driver.version') ?? null },
      devicePlugin: get(u.s, 'devicePlugin.enableDevicePlugin') ?? null, draDriver: get(u.s, 'draDriver.enable') === true, remediation: get(u.s, 'remediationWorkflow.enable') === true,
      exporter: { enable: u.exporterOn, image: get(u.s, 'metricsExporter.image') ?? null, config: u.cfgName, configGiven: u.cfgs.length > 0 } })),
    exporterConfigs: exporterConfigs.map(c => ({ name: c.name, key: c.key, file: c.file, linked: linked.has(c), highResolution: !!highRes(c.doc) })),
    findings,
    scope: 'Known AMD GPU Operator (v1.4.1 to v1.5.1) and Device Metrics Exporter (v1.5.0 to v1.5.5) constraints that a DeviceConfig, an exporter config or a node label shows; not a cluster check. Nodes are matched by the DeviceConfig selector and their amd.com/gpu.product-name label.' + (nodes.length ? '' : ' No Node was given, so the platform and Kubernetes-version checks are skipped.'),
  };
}

export function amdOperatorText(r) {
  const s = r.summary, L = [];
  L.push(`amd-operator: ${s.deviceConfigs} DeviceConfig${s.deviceConfigs === 1 ? '' : 's'}, ${s.exporterConfigs} exporter config${s.exporterConfigs === 1 ? '' : 's'}, ${s.nodes} node${s.nodes === 1 ? '' : 's'}`);
  for (const d of r.deviceConfigs) L.push(`  DeviceConfig ${d.name}: ${d.nodes.length} node${d.nodes.length === 1 ? '' : 's'}${d.products.length ? ` (${d.products.join(', ')})` : ''}; driver ${d.driver.enable ? d.driver.version ?? 'version unset' : 'not managed'}; ${d.draDriver ? 'DRA driver' : 'device plugin'}${d.remediation ? '; auto remediation on' : ''}; exporter ${d.exporter.enable ? `${d.exporter.image ?? 'default image'}${d.exporter.config ? `, config ${d.exporter.config}${d.exporter.configGiven ? '' : ' (not given)'}` : ''}` : 'off'}`);
  if (r.findings.length) L.push('');
  for (const f of r.findings) {
    L.push(`${f.severity.toUpperCase().padEnd(7)} ${f.rule.padEnd(26)} ${f.where} · ${f.setting}`);
    L.push(`        ${f.message}`);
    L.push(`        fix: ${f.fix}`);
    L.push(`        source: ${f.url}`);
  }
  L.push('', `${s.errors} error${s.errors === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.infos} info`, r.scope);
  return L.join('\n') + '\n';
}
