// aiinfra kube-preflight: what Kubernetes v1.38 breaks or silently changes, read from a cluster's own files. Removed and
// merged feature gates, removed APIs, strict IP and CIDR validation, LimitedSwap with pod-level memory, and gang
// scheduling that v1.38 drops without a word when the control plane lacks its gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as K from '../bin/kube-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const F = n => path.join(ROOT, 'tests', 'fixtures', 'kube-138', n);
const run = (argv, stdin = '') => { let out = '', err = ''; const code = K.main(argv, s => { out += s; }, s => { err += s; }, () => stdin); return { code, out, err }; };
const json = (argv, stdin) => { const r = run([...argv, '--json'], stdin); assert.ok(r.code === 0 || r.code === 3, r.err); return JSON.parse(r.out); };
const check = (text, opts = {}) => K.preflight({ files: [{ name: 'x.yaml', ...K.readFile(text, 'x.yaml') }], nodes: opts.nodes ?? null }, { target: '1.38' });
const ids = r => r.findings.map(f => f.id);
const ALL = ['kube-apiserver.yaml', 'kube-scheduler.yaml', 'kubeadm-v1beta4.yaml', 'kubelet-config.yaml', 'workloads.yaml'].flatMap(f => ['--file', F(f)]);

test('the fixture cluster: every rule fires once where planted, and --fail exits 3', () => {
  const r = json([...ALL, '--target', '1.38', '--nodes', F('nodes.json')]);
  assert.equal(r.target, '1.38');
  assert.equal(r.verdict, 'blocked');
  assert.deepEqual(r.counts, { error: 13, warning: 3, info: 0 });
  assert.equal(r.blocking, 13);
  const by = id => r.findings.filter(f => f.id === id);
  assert.deepEqual(by('gate-removed').map(f => f.field).sort(), ['--feature-gates DynamicResourceAllocation=true', '--feature-gates SeparateTaintEvictionController=false', 'featureGates.KubeletTracing', 'featureGates.NodeSwap']);
  assert.match(by('gate-removed').find(f => /DynamicResource/.test(f.field)).message, /DRA itself stays on/);
  assert.deepEqual(by('gate-merged').map(f => f.object), ['kube-scheduler (Pod kube-system/kube-scheduler)'], '--feature-gates VALUE as a separate word');
  assert.equal(by('api-removed').length, 2, 'the APIService and the runtime-config');
  assert.deepEqual(by('ip-strict').map(f => f.field), ['spec.clusterIP', 'spec.loadBalancerSourceRanges[1]', 'spec.template.spec.dnsConfig.nameservers[1]', 'spec.template.spec.hostAliases[0].ip']);
  assert.deepEqual(by('gang-dropped').map(f => f.object), ['Job training', 'Job research/eval-sweep']);
  assert.match(by('gang-dropped')[0].message, /kube-apiserver \(kube-apiserver\.yaml\): --runtime-config=scheduling\.k8s\.io\/v1beta1=true, TopologyAwareWorkloadScheduling=true/);
  assert.match(by('gang-dropped')[1].message, /kube-controller-manager \(kubeadm-v1beta4\.yaml\): WorkloadWithJob=true\./, 'no topology constraint, so no TopologyAwareWorkloadScheduling');
  assert.deepEqual(by('gang-unreachable').map(f => f.object), ['Job research/eval-sweep']);
  assert.deepEqual(by('gang-topology-key').map(f => f.field), ['spec.scheduling.schedulingConstraints.topology[0].key']);
  assert.deepEqual(by('swap-none').map(f => f.object), ['Pod serving/tokenizer-cache'], '8Gi and 8192Mi are the same quantity');
  for (const f of r.findings) {
    assert.deepEqual(Object.keys(f), ['severity', 'id', 'file', 'object', 'field', 'message', 'advice', 'source']);
    assert.ok(Object.values(K.SOURCES).includes(f.source), f.source);
  }
  assert.deepEqual(r.findings.map(f => f.severity), [...Array(13).fill('error'), ...Array(3).fill('warning')], 'errors first');
  assert.deepEqual(Object.keys(r), ['target', 'verdict', 'blocking', 'counts', 'inputs', 'findings', 'scope']);
  assert.deepEqual(r.inputs.components.map(c => c.binary), ['kube-apiserver', 'kube-scheduler', 'kube-controller-manager', 'kubelet', 'kubelet']);
  assert.equal(r.inputs.nodes, 2);
  assert.equal(r.inputs.jobsWithScheduling, 2);
  assert.equal(run([...ALL, '--target', '1.38', '--fail']).code, 3);
  assert.equal(run([...ALL, '--target', '1.38']).code, 0, 'without --fail, findings do not change the exit code');
});

test('a ready control plane and a gang that fits: ready, exit 0 even with --fail', () => {
  const r = run(['--file', F('ready.yaml'), '--target', 'v1.38.0', '--nodes', F('nodes.json'), '--fail']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Kubernetes 1\.38 preflight: ready \(0 blocking, 0 warnings, 0 info\)/);
  assert.match(r.out, /Nothing in these files that v1\.38 is known to break/);
});

test('removed gates: any value, any place (flag, kubelet config, kubeadm map and list, command line)', () => {
  const flag = check('apiVersion: v1\nkind: Pod\nmetadata: {name: kcm}\nspec:\n  containers:\n    - name: kcm\n      command: ["/usr/local/bin/kube-controller-manager", "--feature-gates=ExecProbeTimeout=false"]\n');
  assert.deepEqual(ids(flag), ['gate-removed'], 'a path to the binary is still the binary');
  assert.match(flag.findings[0].advice, /set to false, but a removed gate is refused whatever its value/);
  const shell = check('apiVersion: v1\nkind: Pod\nmetadata: {name: s}\nspec:\n  containers:\n    - name: s\n      command: ["kube-scheduler --feature-gates=MatchLabelKeysInPodAffinity=true --v=2"]\n');
  assert.deepEqual(ids(shell), ['gate-removed'], 'one command string is split into words');
  const kubeadm3 = check('kind: ClusterConfiguration\napiServer:\n  extraArgs:\n    feature-gates: CustomResourceFieldSelectors=true,CRDValidationRatcheting=true\n');
  assert.deepEqual(kubeadm3.findings.map(f => f.field), ['--feature-gates CustomResourceFieldSelectors=true', '--feature-gates CRDValidationRatcheting=true']);
  const kubelet = check('kind: KubeletConfiguration\nfeatureGates:\n  SystemdWatchdog: true\n  SupplementalGroupsPolicy: true\n  RelaxedEnvironmentVariableValidation: false\n');
  assert.equal(kubelet.counts.error, 3);
  const line = check('kubelet --config=/var/lib/kubelet/config.yaml \\\n  --feature-gates=PodSchedulingReadiness=true,AggregatedDiscoveryRemoveBetaType=true');
  assert.deepEqual(line.findings.map(f => f.field), ['--feature-gates PodSchedulingReadiness=true', '--feature-gates AggregatedDiscoveryRemoveBetaType=true']);
  assert.equal(line.inputs.components[0].from, 'command');
  const repeated = check('kube-apiserver --feature-gates=GenericWorkload=true --feature-gates=NodeSwap=true');
  assert.deepEqual(ids(repeated), ['gate-removed'], 'repeated --feature-gates are merged');
  const fine = check('kind: KubeletConfiguration\nfeatureGates:\n  GenericWorkload: true\n');
  assert.equal(fine.verdict, 'ready');
  assert.equal(K.REMOVED_GATES.length, 13);
});

test('removed APIs: an object of that version, an APIService, and runtime-config', () => {
  const r = check('apiVersion: apidiscovery.k8s.io/v2beta1\nkind: APIGroupDiscoveryList\nmetadata: {name: d}\n---\napiVersion: apiregistration.k8s.io/v1\nkind: APIService\nmetadata: {name: v1beta1.metrics.k8s.io}\nspec: {group: metrics.k8s.io, version: v1beta1}\n');
  assert.deepEqual(r.findings.map(f => [f.id, f.object]), [['api-removed', 'APIGroupDiscoveryList d']], 'v1beta1 is still served');
  const off = check('kube-apiserver --runtime-config=metrics.k8s.io/v1alpha1=false,apidiscovery.k8s.io/v2beta1=true');
  assert.deepEqual(off.findings.map(f => f.field), ['--runtime-config apidiscovery.k8s.io/v2beta1=true'], 'turning a removed API off is harmless');
});

test('IP and CIDR parsing: leading zeros, IPv4-mapped IPv6, host bits, and canonical forms', () => {
  assert.deepEqual(K.ipProblems('10.0.0.1'), []);
  assert.deepEqual(K.ipProblems('010.0.0.1'), ['leading-zero']);
  assert.deepEqual(K.ipProblems('10.0.0.00'), ['leading-zero']);
  assert.deepEqual(K.ipProblems('10.0.0.0'), [], 'a single 0 is not a leading zero');
  assert.deepEqual(K.ipProblems('::ffff:10.0.0.1'), ['ipv4-mapped']);
  assert.deepEqual(K.ipProblems('::FFFF:a00:1'), ['ipv4-mapped'], 'hex form, any case');
  assert.deepEqual(K.ipProblems('0:0:0:0:0:ffff:10.0.0.01'), ['ipv4-mapped', 'leading-zero']);
  assert.deepEqual(K.ipProblems('2001:db8::1'), []);
  assert.deepEqual(K.ipProblems('2001:0db8::0001'), [], 'leading zeros in IPv6 groups are fine');
  assert.deepEqual(K.ipProblems('::1'), []);
  assert.deepEqual(K.ipProblems('64:ff9b::10.0.0.1'), [], 'an embedded IPv4 that is not ::ffff: mapped');
  assert.deepEqual(K.ipProblems('fe80::1%eth0'), [], 'not parsed: left to the API server');
  for (const bad of ['', 'gpu-a1', '256.1.1.1', '1.2.3', '1:2:3:4:5:6:7:8:9', '1::2::3', ':::']) assert.deepEqual(K.ipProblems(bad), [], bad);
  assert.equal(K.parseV6('1:2:3:4:5:6:7:8').bytes.length, 16);
  assert.equal(K.parseV6('1:2:3:4:5:6:7::').bytes[15], 0, ':: may stand for one group');
  assert.equal(K.parseV6('1:2:3:4:5:6:7:8::'), null, ':: must stand for at least one group');
  assert.equal(K.parseV6('1:2:3:4:5:6:1.2.3.4').bytes.length, 16);
  assert.deepEqual(K.cidrProblems('10.0.0.0/8'), []);
  assert.deepEqual(K.cidrProblems('10.1.2.3/16'), ['host-bits']);
  assert.deepEqual(K.cidrProblems('10.1.2.3/32'), []);
  assert.deepEqual(K.cidrProblems('0.0.0.0/0'), []);
  assert.deepEqual(K.cidrProblems('010.0.0.0/8'), ['leading-zero']);
  assert.deepEqual(K.cidrProblems('2001:db8::1/32'), ['host-bits']);
  assert.deepEqual(K.cidrProblems('2001:db8::/32'), []);
  assert.deepEqual(K.cidrProblems('::ffff:10.0.0.0/104'), ['ipv4-mapped']);
  assert.deepEqual(K.cidrProblems('10.0.0.0/33'), [], 'an invalid prefix is left to the API server');
  assert.deepEqual(K.cidrProblems('10.0.0.0'), [], 'not a CIDR');
  assert.equal(K.canonicalCidr('10.1.2.3/16'), '10.1.0.0/16');
  assert.equal(K.canonicalCidr('10.1.2.3/20'), '10.1.0.0/20');
  assert.equal(K.canonicalCidr('2001:db8:1:2::5/32'), '2001:db8::/32');
  assert.equal(K.canonicalCidr('2001:db8:0:0:1:0:0:5/96'), '2001:db8:0:0:1::/96');
});

test('IP fields: Pod, CronJob and Service, headless and repeated clusterIPs skipped', () => {
  const r = check([
    'apiVersion: batch/v1', 'kind: CronJob', 'metadata: {name: nightly}', 'spec:', '  jobTemplate:', '    spec:', '      template:', '        spec:',
    '          hostAliases: [{ip: "10.0.0.07", hostnames: [a]}]', '          containers: [{name: c, image: i}]',
    '---', 'kind: Service', 'metadata: {name: h}', 'spec:', '  clusterIP: None', '  clusterIPs: [None]',
    '---', 'kind: Service', 'metadata: {name: d}', 'spec:', '  clusterIP: 10.96.0.10', '  clusterIPs: [10.96.0.10, "fd00::0a"]',
  ].join('\n'));
  assert.deepEqual(r.findings.map(f => f.field), ['spec.jobTemplate.spec.template.spec.hostAliases[0].ip']);
});

test('swap: only with a LimitedSwap kubelet, only when pod-level request equals limit', () => {
  const pod = (req, lim) => `---\nkind: Pod\nmetadata: {name: p}\nspec:\n  resources: {requests: {memory: ${req}}, limits: {memory: ${lim}}}\n  containers: [{name: c, image: i}]\n`;
  const kl = b => `kind: KubeletConfiguration\nmemorySwap: {swapBehavior: ${b}}\n`;
  assert.deepEqual(ids(check(kl('LimitedSwap') + pod('1Gi', '1Gi'))), ['swap-none']);
  assert.deepEqual(ids(check(kl('LimitedSwap') + pod('1G', '1000M'))), ['swap-none']);
  assert.deepEqual(ids(check(kl('LimitedSwap') + pod('1Gi', '2Gi'))), []);
  assert.deepEqual(ids(check(kl('NoSwap') + pod('1Gi', '1Gi'))), []);
  assert.deepEqual(ids(check(pod('1Gi', '1Gi'))), [], 'no kubelet config given');
  assert.deepEqual(ids(check(kl('LimitedSwap') + '---\nkind: Pod\nmetadata: {name: p}\nspec:\n  containers: [{name: c, image: i, resources: {requests: {memory: 1Gi}, limits: {memory: 1Gi}}}]\n')), [], 'container-level resources are not pod-level');
  assert.equal(K.quantity('8Gi'), K.quantity('8192Mi'));
  assert.equal(K.quantity('1.5e3'), 1500);
  assert.equal(K.quantity('500m'), 0.5);
  assert.equal(K.quantity('lots'), null);
});

const JOB = (sched, { par = 8, comp } = {}) => `apiVersion: batch/v1\nkind: Job\nmetadata: {name: j}\nspec:\n  parallelism: ${par}\n${comp ? `  completions: ${comp}\n` : ''}  scheduling:\n${sched}\n  template:\n    spec:\n      containers: [{name: c, image: i}]\n`;
const GANG = n => `    schedulingPolicy:\n      gang:\n        minCount: ${n}`;
const CP = (api, kcm, sch) => `---\nkind: ClusterConfiguration\napiServer:\n  extraArgs:\n${api}\ncontrollerManager:\n  extraArgs:\n    feature-gates: ${kcm}\nscheduler:\n  extraArgs:\n    feature-gates: ${sch}\n`;

test('gang scheduling: dropped, partly checked, unchecked, and AllBeta and api/beta read as on', () => {
  const none = check(JOB(GANG(8)));
  assert.deepEqual(ids(none), ['gang-unchecked']);
  assert.equal(none.findings[0].severity, 'info');
  assert.equal(none.verdict, 'ready');
  const ok = check(JOB(GANG(8)) + CP('    runtime-config: scheduling.k8s.io/v1beta1=true\n    feature-gates: GenericWorkload=true,WorkloadWithJob=true', 'GenericWorkload=true,WorkloadWithJob=true', 'GenericWorkload=true'));
  assert.deepEqual(ids(ok), []);
  const allBeta = check(JOB(GANG(8)) + CP('    runtime-config: api/beta=true\n    feature-gates: AllBeta=true', 'AllBeta=true', 'AllBeta=true'));
  assert.deepEqual(ids(allBeta), []);
  const offWins = check(JOB(GANG(8)) + CP('    runtime-config: api/all=true,scheduling.k8s.io/v1beta1=false\n    feature-gates: AllBeta=true,WorkloadWithJob=false', 'AllBeta=true', 'AllBeta=true'));
  assert.deepEqual(ids(offWins), ['gang-dropped']);
  assert.match(offWins.findings[0].message, /kube-apiserver \(x\.yaml\): --runtime-config=scheduling\.k8s\.io\/v1beta1=true, WorkloadWithJob=true\./);
  const partly = check(JOB(GANG(8)) + '---\nkind: Pod\nmetadata: {name: kube-scheduler}\nspec:\n  containers: [{name: s, command: [kube-scheduler, --feature-gates=GenericWorkload=true]}]\n');
  assert.deepEqual(ids(partly), ['gang-partly-checked']);
  assert.match(partly.findings[0].message, /Not given: kube-apiserver, kube-controller-manager/);
});

test('gang scheduling: minCount invalid or unreachable, topology keys checked against nodes', () => {
  const cp = CP('    runtime-config: scheduling.k8s.io/v1beta1=true\n    feature-gates: AllBeta=true', 'AllBeta=true', 'AllBeta=true');
  for (const bad of ['0', '-2', '2.5', '"8"']) assert.deepEqual(ids(check(JOB(GANG(bad)) + cp)), ['gang-min-count'], bad);
  assert.deepEqual(ids(check(JOB('    schedulingPolicy:\n      gang: {}') + cp)), ['gang-min-count'], 'missing');
  assert.deepEqual(ids(check(JOB(GANG(8), { par: 8, comp: 4 }) + cp)), ['gang-unreachable'], 'completions caps what runs at once');
  assert.deepEqual(ids(check(JOB(GANG(2), { par: 1 }).replace('  parallelism: 1\n', '') + cp)), ['gang-unreachable'], 'parallelism defaults to 1');
  assert.deepEqual(ids(check(JOB(GANG(8), { par: 16, comp: 8 }) + cp)), []);
  const topo = `${GANG(2)}\n    schedulingConstraints:\n      topology:\n        - key: example.com/rack\n        - key: topology.kubernetes.io/zone`;
  const nodes = [{ metadata: { labels: { 'topology.kubernetes.io/zone': 'a' } } }, { metadata: {} }];
  const t = check(JOB(topo) + cp, { nodes });
  assert.deepEqual(t.findings.map(f => f.field), ['spec.scheduling.schedulingConstraints.topology[0].key']);
  assert.deepEqual(ids(check(JOB(topo) + cp)), [], 'no --nodes, no label check');
  assert.deepEqual(ids(check(JOB(topo) + cp, { nodes: [] })), [], 'an empty node list proves nothing');
  const needTopo = check(JOB(topo) + CP('    runtime-config: scheduling.k8s.io/v1beta1=true\n    feature-gates: GenericWorkload=true,WorkloadWithJob=true', 'GenericWorkload=true,WorkloadWithJob=true', 'GenericWorkload=true'), { nodes });
  assert.deepEqual(ids(needTopo), ['gang-dropped', 'gang-topology-key']);
  assert.equal((needTopo.findings[0].message.match(/TopologyAwareWorkloadScheduling=true/g) || []).length, 3, 'topology constraints need the gate on all three');
  const noSched = check('kind: Job\nmetadata: {name: plain}\nspec:\n  parallelism: 2\n  template:\n    spec:\n      containers: [{name: c, image: i}]\n');
  assert.deepEqual(ids(noSched), [], 'a Job without spec.scheduling is not a gang');
});

test('inputs: JSON, kubectl List, YAML lists, comments-only documents, and errors', () => {
  const list = JSON.stringify({ kind: 'List', items: [{ apiVersion: 'metrics.k8s.io/v1alpha1', kind: 'PodMetrics', metadata: { name: 'p' } }] });
  assert.deepEqual(ids(check(list)), ['api-removed']);
  assert.deepEqual(ids(check('# a header\n---\n' + 'apiVersion: metrics.k8s.io/v1alpha1\nkind: NodeMetrics\nmetadata: {name: n}\n')), ['api-removed']);
  assert.throws(() => K.readFile('  \n', 'e.yaml'), /e\.yaml: empty/);
  assert.throws(() => K.readFile('{not json', 'b.json'), /b\.json: not valid JSON/);
  assert.throws(() => K.readFile('- 1\n- 2\n', 'l.yaml'), /no Kubernetes object/);
  assert.deepEqual(K.gateMap('A=true, B=false,C'), { A: 'true', B: 'false', C: 'true' });
  assert.deepEqual(K.gateMap({ A: true }), { A: 'true' });
});

test('CLI: stdin once, --flag=value, refusals, bad target, unreadable files', () => {
  const r = run(['--file=-', '--target=1.38', '--json'], 'kubelet --feature-gates=NodeSwap=true');
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).inputs.files[0], 'stdin');
  const fails = (argv, re) => { const x = run(argv); assert.equal(x.code, 2, `${argv.join(' ')}: ${x.out}`); assert.match(x.err, re); assert.equal(x.out, ''); };
  fails(['--file', '-', '--file', '-', '--target', '1.38'], /stdin \(-\) can be read only once/);
  fails(['--file', '-', '--nodes', '-', '--target', '1.38'], /stdin \(-\) can be read only once/);
  fails(['--file', F('ready.yaml'), '--target', '1.37'], /only 1\.38 is checked \(got 1\.37\)/);
  fails(['--file', F('ready.yaml'), '--target', 'latest'], /only 1\.38/);
  fails(['--file', F('ready.yaml')], /missing --target/);
  fails(['--target', '1.38'], /missing --file/);
  fails(['--file', F('ready.yaml'), '--target', '1.38', '--targte', '1.38'], /unknown flag --targte/);
  fails(['--file', F('ready.yaml'), '--target'], /--target needs a value/);
  fails(['--file', F('ready.yaml'), '--target', '1.38', '--target', '1.38'], /--target is given twice/);
  fails(['--file', F('ready.yaml'), '--target', '1.38', '--json=yes'], /--json takes no value/);
  fails(['--file', F('ready.yaml'), '--target', '1.38', 'extra'], /unexpected argument extra/);
  const missing = run(['--file', F('nope.yaml'), '--target', '1.38']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /ENOENT|no such file/);
  const badNodes = run(['--file', F('ready.yaml'), '--target', '1.38', '--nodes', F('kubelet-config.yaml')]);
  assert.equal(badNodes.code, 2);
  assert.match(badNodes.err, /not a node list/);
  for (const h of ['--help', '-h']) { const x = run([h, '--nope']); assert.equal(x.code, 0); assert.match(x.out, /^aiinfra kube-preflight --file FILE/); }
});

test('aiinfra kube-preflight runs through the entry point', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'kube-preflight', '--file', F('ready.yaml'), '--target', '1.38', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).verdict, 'ready');
  assert.ok(fs.readFileSync(path.join(ROOT, 'docs', 'KUBE-PREFLIGHT.md'), 'utf8').includes('aiinfra kube-preflight'));
});
