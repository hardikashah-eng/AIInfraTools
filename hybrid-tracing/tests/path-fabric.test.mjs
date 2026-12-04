import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFabric } from '../src/path-fabric.mjs';
import { ethtool } from '../../fleetops/src/adapters/fabric.mjs';
import { ncclInspector } from '../../fleetops/src/traces.mjs';

const topology = [
  { job: 'j', comm: 'c', rank: 0, site: 'local', node: 'node-a', gpuUuid: 'GPU-a',
    nic: 'mlx5_0/1', rail: 'r1', switch: 'leaf', port: 1 },
  { job: 'j', comm: 'c', rank: 1, site: 'local', node: 'node-b', gpuUuid: 'GPU-b',
    nic: 'mlx5_1/1', rail: 'r1', switch: 'leaf', port: 2 },
];
const event = (rank = 0, t = 100) => ({ t, job: 'j', comm: 'c', rank, kind: 'timeout' });
const count = (sw, port, t, f, value, extra = {}) => ({ switch: sw, port, t, [f]: value, ...extra });

test('correlates growing NIC and switch counters from independent ports with the affected rank', () => {
  const ports = [
    ...ethtool('rx_prio3_pause: 20', { node: 'node-a', iface: 'mlx5_0/1', t: 90 }),
    ...ethtool('rx_prio3_pause: 50', { node: 'node-a', iface: 'mlx5_0/1', t: 110 }),
    count('leaf', 1, 99, 'symbolErrors', 4),
    count('leaf', '1', 100, 'symbolErrors', 7),
    count('leaf', 2, 110, 'symbolErrors', 999),
  ];
  const out = analyzeFabric({ topology, ports, incidents: [event()] });
  const [i] = out.incidents;
  assert.equal(i.mapping.gpuUuid, 'GPU-a');
  assert.equal(i.mapping.rail, 'r1');
  assert.equal(i.attribution, 'path-correlated');
  assert.deepEqual(i.nic.deltas, [{ source: 'ethtool', field: 'pfcPause', delta: 30, from: 90, to: 110 }]);
  assert.equal(i.switchPort.deltas[0].delta, 3);
  assert.equal(out.recurrence.paths.length, 0);
});

test('reads FleetOps collective records and requires comparable same-op peers', () => {
  const sample = (rank, duration, size = 4096) => ({ header: { id: 'c', rank },
    metadata: { dump_timestamp_us: 1e8, hostname: `node-${rank}` },
    coll_perf: { coll: 'AllReduce', coll_sn: 17, coll_msg_size_bytes: size, coll_exec_time_us: duration } });
  const entries = [sample(0, 8500), sample(1, 2000), sample(2, 2500), sample(3, 100, 42)];
  const collectives = ncclInspector(entries.map(e => JSON.stringify(e)).join('\n'), { job: 'j' });
  assert.equal(analyzeFabric({ collectives: collectives.slice(0, 2) }).incidents.length, 0);
  const [i, ...rest] = analyzeFabric({ collectives }).incidents;
  assert.equal(rest.length, 0);
  assert.equal(i.rank, 0);
  assert.equal(i.kind, 'slow');
  assert.equal(i.collective.peers, 2);
  assert.equal(i.attribution, 'unknown');
});

test('partial topology, stale samples, resets, conflicts and unrelated sources are not healthy or causal', () => {
  const partial = [{ job: 'j', rank: 0, site: 'local', node: 'node-a', nic: 'eth7', gpuUuid: 'GPU-a' }];
  const ports = [
    count('node-a', 'eth7', 95, 'pfcPause', 200),
    count('node-a', 'eth7', 105, 'pfcPause', 1),
    count('node-a', 'eth7', 45, 'xmitWait', 100),
    count('node-a', 'eth7', 151, 'xmitWait', 180),
    count('node-a', 'eth7', 90, 'rdmaErrors', 1, { source: 'one' }),
    count('node-a', 'eth7', 110, 'rdmaErrors', 3, { source: 'two' }),
    count('node-a', 'eth7', 90, 'cnpSent', 5),
    count('node-a', 'eth7', 90, 'cnpSent', 7),
    count('node-a', 'eth7', 110, 'cnpSent', 100),
  ];
  const [i] = analyzeFabric({ topology: partial, incidents: [event()], ports }).incidents;
  assert.equal(i.attribution, 'unknown');
  assert.equal(i.nic.coverage, 'unknown');
  assert.equal(i.nic.resets.length, 1);
  assert.equal(i.switchPort.coverage, 'unmapped');
  const [ambiguous] = analyzeFabric({ topology: [...partial, { ...partial[0], nic: 'eth8' }],
    incidents: [event()], ports }).incidents;
  assert.equal(ambiguous.topologyCoverage, 'ambiguous');
});

test('reports mixed evidence and observations across different GPU identities on one rail', () => {
  const ports = topology.flatMap(m => [95, 105].map(t =>
    count(m.node, m.nic, t, 'ackTimeouts', t, { nic: true, site: 'local' })));
  const deviceEvents = [
    { t: 99, gpuUuid: 'GPU-a', kind: 'xid' },
    { t: 99, gpuUuid: 'GPU-b', kind: 'corrected-ecc' },
  ];
  const { incidents, recurrence, excluded } = analyzeFabric({ topology, ports, deviceEvents, incidents: [event(), event(1)] });
  assert.deepEqual(incidents.map(i => i.attribution), ['mixed-evidence', 'path-correlated']);
  assert.deepEqual(recurrence.paths, [{ site: 'local', rail: 'r1', gpuUuids: ['GPU-a', 'GPU-b'], incidents: 2 }]);
  assert.equal(recurrence.devices.length, 0);
  assert.equal(excluded.deviceEvents, 1);
});

test('tracks independent device evidence across known distinct rails without declaring a fault', () => {
  const second = { ...topology[0], rank: 3, rail: 'r2' };
  const deviceEvents = [100, 300].map(t => ({ t, gpuUuid: 'GPU-a', kind: 'diagnostic-failed' }));
  const out = analyzeFabric({ topology: [...topology, second], incidents: [event(), event(3, 300)], deviceEvents });
  assert.equal(analyzeFabric({ topology: [...topology, second],
    incidents: [event(), event(3)], deviceEvents }).recurrence.devices.length, 0);
  assert.deepEqual(out.incidents.map(i => i.attribution), ['device-correlated', 'device-correlated']);
  assert.deepEqual(out.recurrence.devices[0].paths,
    [{ site: 'local', rail: 'r1' }, { site: 'local', rail: 'r2' }]);
});

test('does not mix identically named ports from different sites or expose unrelated event fields', () => {
  const incident = { ...event(), site: 'local', requestBody: 'secret' };
  const ports = [90, 110].flatMap(t => [
    count('leaf', 1, t, 'pfcPause', t, { site: 'remote' }),
    count('leaf', 1, t, 'pfcPause', 12, { site: 'local' }),
  ]);
  const [i] = analyzeFabric({ topology, incidents: [incident], ports }).incidents;
  assert.equal(i.attribution, 'unknown');
  assert.equal(i.switchPort.coverage, 'observed');
  assert.equal(i.requestBody, undefined);
  assert.throws(() => analyzeFabric({ ports: {} }), /must be an array/);
});
