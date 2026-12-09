// fleetops impact with the fabric: a node's InfiniBand, RoCE or EFA links are found through ibnetdiscover edges, switch
// port records that name the node as their peer, and the node's own NIC counters. A link that went down is hard
// evidence, other link errors soft, congestion only context, and the action names the link to fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import { impact } from '../src/impact.mjs';
import { nodeLinks, linkEvidence } from '../src/fabric-impact.mjs';
import * as F from '../src/adapters/fabric.mjs';
import * as Topo from '../src/adapters/topology.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

const IBNET = `Switch 36 "S-0002c90300a1b2c3"  # "leaf-03" enhanced port 0 lid 12 lmc 0
[17] "H-0002c90300001201"[1](2c90300001201)  # "gpu-12 mlx5_0" lid 40 4xNDR
[18] "H-0002c90300001301"[1](2c90300001301)  # "gpu-13 mlx5_0" lid 41 4xNDR

Ca 1 "H-0002c90300001201"  # "gpu-12 mlx5_0"
[1](2c90300001201) "S-0002c90300a1b2c3"[17]  # lid 40 lmc 0 "leaf-03" lid 12 4xNDR

Ca 1 "H-0002c90300001301"  # "gpu-13 mlx5_0"
[1](2c90300001301) "S-0002c90300a1b2c3"[18]  # lid 41 lmc 0 "leaf-03" lid 12 4xNDR
`;
const pq = (port, c) => `# Port counters: Lid 12 port ${port} (CapMask: 0x5A00)\nPortSelect:......................${port}\n${Object.entries(c).map(([k, v]) => `${k}:${'.'.repeat(Math.max(1, 33 - k.length))}${v}`).join('\n')}\n`;

function seed() {
  const s = new MemStore();
  s.append('topology', Topo.ibnetdiscover(IBNET, { t: T - 10 * H }));
  s.append('inventory', ['gpu-12', 'gpu-13', 'gpu-14'].map(node => ({ t: T - 10 * H, node, vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, gpus: Array.from({ length: 8 }, (_, i) => ({ gpu: String(i) })), source: 'nvidia-smi' })));
  s.append('placement', [
    { t: T - 5 * H, job: 'chat', pod: 'chat-0', class: 'inference', node: 'gpu-12', gpuCount: 8, start: T - 5 * H },
    { t: T - 5 * H, job: 'chat', pod: 'chat-1', class: 'inference', node: 'gpu-13', gpuCount: 8, start: T - 5 * H },
  ]);
  s.append('serving', [{ t: T - 300, pool: 'chat', windowS: 300, rate: 10 }]);
  // leaf-03/17 (gpu-12): the link went down once and symbol errors climbed; leaf-03/18 (gpu-13): xmit wait only
  s.append('port', F.perfquery(pq(17, { SymbolErrorCounter: 10, LinkDownedCounter: 2, PortXmitWait: 100 }) + pq(18, { SymbolErrorCounter: 0, PortXmitWait: 1000 }), { switch: 'leaf-03', t: T - 3 * H }));
  s.append('port', F.perfquery(pq(17, { SymbolErrorCounter: 1210, LinkDownedCounter: 3, PortXmitWait: 100 }) + pq(18, { SymbolErrorCounter: 0, PortXmitWait: 90000 }), { switch: 'leaf-03', t: T - 600 }));
  return s;
}

test('links come from ibnetdiscover edges, peer-named switch ports and NIC counters; growth decides the kind', () => {
  const s = seed();
  // gpu-14: a fabric manager export names it as the peer (no ibnetdiscover), and its RoCE NIC shows receive errors
  s.append('port', [{ t: T - 2 * H, switch: 'spine-roce-1', port: 'Ethernet12', peer: 'gpu-14', pfcPause: 10 }, { t: T - 60, switch: 'spine-roce-1', port: 'Ethernet12', peer: 'gpu-14', pfcPause: 5000 }]);
  s.append('port', [...F.ethtool('rx_discards_phy: 0\nlink_down_events_phy: 1\n', { node: 'gpu-14', iface: 'ens1np0', t: T - 2 * H }), ...F.ethtool('rx_discards_phy: 42\nlink_down_events_phy: 1\n', { node: 'gpu-14', iface: 'ens1np0', t: T - 60 })]);
  const links = nodeLinks(s, ['gpu-12', 'gpu-13', 'gpu-14'], { from: T - 24 * H, to: T });
  assert.deepEqual(links.map(l => [l.node, l.link, l.side, l.kind]), [
    ['gpu-12', 'leaf-03/17', 'switch', 'link down'], ['gpu-14', 'gpu-14 ens1np0', 'nic', 'errors'], ['gpu-13', 'leaf-03/18', 'switch', 'congestion'], ['gpu-14', 'spine-roce-1/Ethernet12', 'switch', 'congestion'],
  ]);
  assert.deepEqual(links[0].errors, { symbolErrors: 1200, linkDowned: 1 });
  assert.deepEqual(links[1].errors, { xmitDiscards: 42 }, 'link_down_events_phy did not grow');
  assert.deepEqual(links[2].congestion, { xmitWait: 89000 });
  assert.deepEqual(linkEvidence(links).map(e => [e.node, e.code, e.severity, e.msg]), [['gpu-12', 'leaf-03/17', 'hard', 'symbolErrors +1,200, linkDowned +1'], ['gpu-14', 'gpu-14 ens1np0', 'soft', 'xmitDiscards +42']]);
  assert.deepEqual(nodeLinks(s, [], { from: 0, to: T }), []);
  assert.deepEqual(nodeLinks(s, ['gpu-99'], { from: 0, to: T }), []);
  // an ibnetdiscover link with no counters in the window is still listed
  assert.deepEqual(nodeLinks(s, ['gpu-12'], { from: T - 60, to: T }).map(l => [l.link, l.kind]), [['leaf-03/17', 'no counters']]);
});

test('impact: a link down with healthy GPUs says drain the work and fix the link; congestion alone is no evidence', () => {
  const s = seed();
  const r = impact(s, 'gpu-12', { at: T });
  assert.equal(r.action.verdict, 'drain');
  assert.deepEqual(r.action.fabric, ['leaf-03/17']);
  assert.match(r.action.do, /chat keeps 1 of 2 replica\(s\)\. The GPUs show no fault; the link does: fix leaf-03\/17 \(symbolErrors \+1,200, linkDowned \+1\): reseat or replace the cable or optic/);
  assert.deepEqual(r.evidence.map(e => [e.what, e.code, e.severity]), [['fabric', 'leaf-03/17', 'hard']]);
  assert.equal(r.fabric[0].link, 'leaf-03/17');
  const c = impact(s, 'gpu-13', { at: T });
  assert.equal(c.action.verdict, 'no-evidence');
  assert.equal(c.action.fabric, undefined);
  assert.deepEqual(c.fabric.map(l => [l.link, l.kind]), [['leaf-03/18', 'congestion']]);
  // a GPU target looks at its node's links too
  assert.deepEqual(impact(s, 'gpu-12/3', { at: T }).fabric.map(l => l.link), ['leaf-03/17']);
});

test('impact: soft link errors are watch; with a GPU fault as well, the link is an extra fix', () => {
  const s = seed();
  s.append('port', [...F.ethtool('rx_discards_phy: 0\n', { node: 'gpu-13', iface: 'ens1np0', t: T - 2 * H }), ...F.ethtool('rx_discards_phy: 9\n', { node: 'gpu-13', iface: 'ens1np0', t: T - 60 })]);
  const w = impact(s, 'gpu-13', { at: T });
  assert.equal(w.action.verdict, 'watch');
  assert.match(w.action.do, /soft signals only.*The GPUs show no fault; the link does: fix gpu-13 ens1np0 \(xmitDiscards \+9\)/);
  s.append('log', [{ t: T - H, node: 'gpu-12', gpu: 2, code: 'xid79', class: 'bus', severity: 'hard', msg: 'fallen off the bus', source: 'kernel' }]);
  const d = impact(s, 'gpu-12', { at: T });
  assert.equal(d.action.verdict, 'drain');
  assert.match(d.action.do, / Also fix leaf-03\/17/);
  assert.doesNotMatch(d.action.do, /The GPUs show no fault/);
});

test('CLI: impact lists the network links', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-fimp-')), 's'), st = await openStore(dir), m = seed();
  for (const k of ['topology', 'inventory', 'placement', 'serving', 'port']) st.append(k, m.query(k, {}));
  st.flush?.();
  const out = run(['impact', 'gpu-12', '--store', dir, '--at', '2026-12-08T18:00:00Z']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Network links:\n {2}gpu-12 {7}leaf-03\/17 {9}link down {2}symbolErrors \+1,200, linkDowned \+1/);
  assert.match(out.stdout, /hard {2}gpu-12 {2}fabric leaf-03\/17 {2}symbolErrors/);
  assert.match(out.stdout, /DRAIN: .*The GPUs show no fault; the link does: fix leaf-03\/17/);
});
