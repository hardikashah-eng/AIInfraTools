// "AIInfraTools 0.8": a 76-second promo of the whole toolkit at v0.8.1, not only what changed. It opens on a fleet that
// spans six chip vendors and four kinds of site, says what AIInfraTools is, then shows what is unique about it: the loop
// on a real cluster, one trace replayed on every vendor's chip, agent economics, the Hybrid Inference Review, proof of
// the hardware, a security review it is built to pass, and agents running it themselves.
//   00–07 The fleet (frame 0 is the thumbnail) · 07–12 What it is · 12–20 The loop · 20–28 Every vendor
//   28–35 Agents · 35–43 What runs where · 43–51 Proof · 51–58 Security · 58–64 Agent-native · 64–70 Checked
//   70–76.5 Call to action
// Every figure comes from running the commands at v0.8.1 on their bundled examples, test fixtures and the public Philly
// trace (aiinfra demo, fleetscope vendors, aiinfra assess --demo, aiinfra review --demo, fleetops contract explain,
// gpu-health accept check, the MCP server's tools/list, npm test); a line on screen says which. Each scene lays out
// for landscape (1920×1080) or portrait (1080×1350).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { Chip, Kicker, prog, Rise, Scene, Source, Terminal, Title, usePortrait } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => {
  const P = usePortrait();
  return <AbsoluteFill style={{ padding: P ? '90px 70px 120px' : '80px 120px 120px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>;
};
const Cmd: React.FC<{ at: number; children: string }> = ({ at, children }) => {
  const P = usePortrait();
  return (
    <Rise at={at}>
      <div style={{ display: 'inline-block', marginTop: P ? 26 : 30, padding: '10px 20px', borderRadius: 10, background: '#070b16', border: `1px solid ${C.line}`, fontFamily: MONO, fontSize: P ? 22 : 26, color: C.ink2 }}>
        <span style={{ color: C.plan }}>$ </span>{children}
      </div>
    </Rise>
  );
};
const Card: React.FC<{ at: number; children: React.ReactNode; color?: string; style?: React.CSSProperties }> = ({ at, children, color = C.line, style }) => {
  const p = prog(useCurrentFrame(), at, 16);
  return <div style={{ opacity: p, transform: `translateY(${(1 - p) * 24}px)`, background: C.panel, border: `1px solid ${C.line}`, borderTop: `5px solid ${color}`, borderRadius: 16, padding: '20px 24px', boxSizing: 'border-box', ...style }}>{children}</div>;
};
const Badge: React.FC<{ ok: boolean; children?: React.ReactNode }> = ({ ok, children }) => {
  const c = ok ? C.good : C.bad;
  return <span style={{ padding: '2px 12px', borderRadius: 8, border: `2px solid ${c}`, color: c, fontWeight: 800, fontSize: '0.8em', letterSpacing: 1, whiteSpace: 'nowrap' }}>{children ?? (ok ? 'PASS' : 'FAIL')}</span>;
};

// The sites of one hybrid fleet and chips each might run: every chip here is in the accelerator registry at v0.8.1
const SITES: { name: string; color: string; chips: string[] }[] = [
  { name: 'On-prem', color: C.plan, chips: ['NVIDIA H100 · B300', 'AMD MI300X', 'Intel Gaudi 3'] },
  { name: 'Neocloud', color: C.neo, chips: ['AMD MI355X', 'NVIDIA GB300 NVL72', 'SambaNova SN50'] },
  { name: 'Cloud', color: C.verify, chips: ['Google TPU7x', 'AWS Trainium3', 'NVIDIA H200'] },
  { name: 'Model APIs', color: C.account, chips: ['per-token prices', 'gateway fallbacks', 'data residency'] },
];

// 00–07 · The fleet: drawn in full on frame 0 (the thumbnail), then joined into one view.
export const EOpen: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const joinAt = 100, j = prog(f, joinAt, 24), pulse = 0.5 + 0.5 * Math.sin(f / 6);
  const Wv = P ? 940 : 1680, Hv = P ? 800 : 500;
  const bw = P ? 430 : 375, bh = P ? 250 : 236;
  const boxes = P
    ? [{ x: 0, y: 0 }, { x: Wv - bw, y: 0 }, { x: 0, y: Hv - bh }, { x: Wv - bw, y: Hv - bh }]
    : SITES.map((_, i) => ({ x: i * (bw + (Wv - 4 * bw) / 3), y: 0 }));
  const hub = P ? { x: Wv / 2, y: Hv / 2, w: 380, h: 96 } : { x: Wv / 2, y: Hv - 48, w: 420, h: 96 };
  const end = (b: { x: number; y: number }) => P ? { x: b.x + bw / 2, y: b.y < Hv / 2 ? b.y + bh : b.y } : { x: b.x + bw / 2, y: b.y + bh };
  return (
    <Scene fadeIn={false}>
      <Pad>
        <Kicker color={C.plan} at={0}>AIInfraTools 0.8</Kicker>
        <Title at={0} size={P ? 54 : 60}>Your inference fleet: six chip vendors, four kinds of site.</Title>
        <div style={{ marginTop: P ? 30 : 30 }}>
          <svg width={Wv} height={Hv} viewBox={`0 0 ${Wv} ${Hv}`} style={{ overflow: 'visible' }}>
            {boxes.map((b, i) => {
              const e = end(b);
              return <line key={i} x1={hub.x} y1={hub.y} x2={e.x} y2={e.y} stroke={j > 0 ? C.good : C.line} strokeWidth={j > 0 ? 5 : 3} strokeDasharray={j > 0 ? '0' : '10 10'} strokeOpacity={j > 0 ? 0.55 + 0.45 * pulse : 1} />;
            })}
            {SITES.map((s, i) => (
              <g key={s.name} transform={`translate(${boxes[i].x}, ${boxes[i].y})`}>
                <rect width={bw} height={bh} rx={18} fill={C.panel} stroke={s.color} strokeWidth={3} />
                <text x={28} y={56} fontSize={P ? 36 : 38} fontWeight={800} fill={s.color}>{s.name}</text>
                {s.chips.map((c, k) => <text key={c} x={28} y={(P ? 112 : 110) + k * (P ? 44 : 42)} fontSize={P ? 25 : 25} fontFamily={MONO} fill={C.ink2}>{c}</text>)}
              </g>
            ))}
            <g transform={`translate(${hub.x - hub.w / 2}, ${hub.y - hub.h / 2})`}>
              <rect width={hub.w} height={hub.h} rx={22} fill={C.panel2} stroke={j > 0 ? C.good : C.ink2} strokeWidth={3} />
              {j > 0 && <rect width={hub.w} height={hub.h} rx={22} fill={C.good} opacity={0.14 * j} />}
              <text x={hub.w / 2} y={hub.h * 0.62} textAnchor="middle" fontSize={P ? 34 : 38} fontWeight={800} fill={C.ink}>{j > 0.5 ? 'one fleet' : 'who sees all of it?'}</text>
            </g>
          </svg>
        </div>
        <Rise at={joinAt + 22}><div style={{ fontSize: P ? 34 : 40, fontWeight: 800, color: C.good, marginTop: P ? 26 : 34 }}>AIInfraTools runs it as one: plan, prove, protect, optimize.</div></Rise>
      </Pad>
    </Scene>
  );
};

// 07–12 · What it is: on top of what you run.
export const EIntro: React.FC = () => {
  const P = usePortrait();
  const stack = ['vLLM', 'SGLang', 'llm-d', 'NVIDIA Dynamo', 'LiteLLM', 'Kubernetes', 'DCGM', 'NVSentinel', 'Prometheus', 'OpenTelemetry', 'Langfuse', 'Claude Code'];
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 82 : 96, fontWeight: 800, letterSpacing: -2 }}>AIInfraTools</div></Rise>
        <Rise at={10}><div style={{ fontSize: P ? 40 : 48, fontWeight: 600, color: C.ink2, marginTop: 6, lineHeight: 1.2 }}>The open-source operations toolkit for AI inference fleets.</div></Rise>
        <Rise at={30}>
          <div style={{ fontSize: P ? 40 : 46, fontWeight: 700, marginTop: P ? 44 : 50, lineHeight: 1.25 }}>
            Find the waste. Identify the fix. <span style={{ color: C.plan }}>Validate the impact.</span>
          </div>
        </Rise>
        <Rise at={44}><div style={{ fontSize: P ? 28 : 32, color: C.ink2, marginTop: 18 }}>It reads what you already run. Nothing to replace.</div></Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: P ? 30 : 34, maxWidth: P ? 940 : 1640 }}>
          {stack.map((t, i) => <Chip key={t} at={58 + i * 4} color={C.verify} size={P ? 24 : 27}>{t}</Chip>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 12–20 · The loop on a real cluster. Figures: aiinfra demo at v0.8.1 (the public Philly trace, 2017-11-08 → 11-15).
export const ELoop: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const steps: [string, string, string, string][] = [
    ['Observe', '315,422', 'GPU-hours of training attempts. 20% in attempts that failed or restarted.', C.verify],
    ['Diagnose', '9 incidents', '6 were one namespace failing in bulk: a workload problem, not the hardware.', C.neo],
    ['Simulate', '$6,914/wk', 'from capping that namespace\'s retries, worked out before anything changes.', C.account],
    ['Approve', 'a person', 'approves the first stage. The tools never approve on their own.', C.good],
  ];
  const w = P ? 940 : 375;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>The loop, on a real GPU cluster</Kicker>
        <Title size={P ? 54 : 62}>One week of a 552-machine cluster, end to end.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 14 : 0, alignItems: P ? 'stretch' : 'stretch', marginTop: 36 }}>
          {steps.map(([k, v, l, c], i) => (
            <React.Fragment key={k}>
              <Card at={18 + i * 16} color={c} style={{ width: w, padding: P ? '14px 24px' : '20px 24px' }}>
                <div style={{ fontSize: P ? 22 : 24, fontWeight: 700, color: c, letterSpacing: 2, textTransform: 'uppercase' }}>{k}</div>
                <div style={{ fontSize: P ? 40 : 46, fontWeight: 800, letterSpacing: -1, marginTop: 4, whiteSpace: 'nowrap' }}>{v}</div>
                <div style={{ fontSize: P ? 22 : 23, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{l}</div>
              </Card>
              {!P && i < steps.length - 1 && <div style={{ alignSelf: 'center', fontSize: 40, color: C.line, padding: '0 10px', opacity: prog(f, 26 + i * 16, 10) }}>→</div>}
            </React.Fragment>
          ))}
        </div>
        <Cmd at={100}>npx aiinfra-tools demo</Cmd>
      </Pad>
      <Source at={30}>aiinfra demo at v0.8.1 on the public Philly GPU cluster trace (one week, November 2017)</Source>
    </Scene>
  );
};

// 20–28 · Every vendor. Figures: fleetscope vendors --template burst --trace tests/fixtures/vendors-spike.csv at v0.8.1.
export const EVendors: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const rows: [string, string, number, string, string][] = [
    ['MI355X', 'AMD', 2.79, '99.4% in SLO · 7 GPUs', C.good],
    ['H100', 'NVIDIA', 3.89, '95.8% · 18 GPUs', C.verify],
    ['B200', 'NVIDIA', 3.93, '99.7% · 8 GPUs', C.verify],
    ['Gaudi 3', 'Intel · estimated', 5.68, '97.1% · 27 GPUs', C.account],
    ['H200', 'NVIDIA', 6.64, '97.6% · 21 GPUs', C.verify],
  ];
  const maxW = P ? 430 : 620, max = 6.64;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.neo}>Vendor-neutral</Kicker>
        <Title size={P ? 52 : 60}>Replay the same traffic on every vendor's chip.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 30 : 70, marginTop: 34, alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: P ? 14 : 16 }}>
            {rows.map(([chip, vendor, v, note, c], i) => {
              const p = prog(f, 16 + i * 9, 22);
              return (
                <div key={chip} style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
                  <div style={{ width: P ? 230 : 250 }}>
                    <div style={{ fontSize: P ? 28 : 30, fontWeight: 800, color: i === 0 ? C.good : C.ink }}>{chip}</div>
                    <div style={{ fontSize: P ? 19 : 20, color: C.muted }}>{vendor}</div>
                  </div>
                  <div style={{ height: 38, width: Math.max(maxW * v / max, 40) * p, borderRadius: 8, background: c, opacity: i === 0 ? 1 : 0.75 }} />
                  <div style={{ opacity: p, whiteSpace: 'nowrap' }}>
                    <div style={{ fontSize: P ? 27 : 30, fontWeight: 800 }}>${v.toFixed(2)}<span style={{ fontSize: '0.6em', color: C.ink2, fontWeight: 600 }}> /M out</span></div>
                    <div style={{ fontSize: P ? 18 : 19, color: C.muted }}>{note}</div>
                  </div>
                </div>
              );
            })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18, width: P ? 940 : 640 }}>
            <Rise at={70} dy={10}><div style={{ fontSize: P ? 27 : 31, lineHeight: 1.3 }}>Each chip sized to <b>TTFT ≤ 2 s, TPOT ≤ 60 ms</b> for 95% of requests, with bursts, cold starts and KV limits simulated.</div></Rise>
            <Rise at={90} dy={10}><div style={{ fontSize: P ? 27 : 31, lineHeight: 1.3, color: C.good, fontWeight: 700 }}>Cheapest that meets it: AMD MI355X, 28% below the fleet as drawn.</div></Rise>
            <Rise at={110} dy={10}><div style={{ fontSize: P ? 24 : 27, lineHeight: 1.3, color: C.ink2 }}>Or split one model across vendors: prefill on one chip, decode on another.</div></Rise>
          </div>
        </div>
        <Cmd at={124}>{P ? 'fleetscope vendors --trace requests.csv' : 'fleetscope vendors --trace requests.csv      # NVIDIA, AMD, Intel side by side'}</Cmd>
      </Pad>
      <Source at={30}>618-request burst fixture, Llama 3.3 70B; registry placeholder prices, not quotes; uncalibrated</Source>
    </Scene>
  );
};

// 28–35 · Agent economics. Figures: aiinfra assess --demo at v0.8.1 (a synthetic agent workload).
export const EAgents: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const pairs: [string, string, string, number, string][] = [
    ['Cost per month', '$2,251', '$1,339', 1338.68 / 2250.68, '−41%'],
    ['Time to first token', '709 ms', '429 ms', 429 / 709, '−39%'],
  ];
  const bar = P ? 560 : 760;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Agent economics</Kicker>
        <Title size={P ? 52 : 60}>Where your agents waste tokens, time and money.</Title>
        <Rise at={14}><div style={{ fontSize: P ? 26 : 30, color: C.ink2, marginTop: 14 }}>1,879 calls in 660 sessions · 72 input tokens per output token · 81% from cache, 94% reachable</div></Rise>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 22, marginTop: 32 }}>
          {pairs.map(([l, a, b, r, d], i) => {
            const p = prog(f, 30 + i * 16, 24);
            return (
              <div key={l}>
                <div style={{ fontSize: P ? 24 : 27, color: C.ink2, marginBottom: 8 }}>{l}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
                  <div style={{ position: 'relative', width: bar, height: 40 }}>
                    <div style={{ position: 'absolute', inset: 0, borderRadius: 8, background: C.panel2, border: `1px solid ${C.line}` }} />
                    <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: bar * (1 - (1 - r) * p), borderRadius: 8, background: C.account }} />
                  </div>
                  <div style={{ fontSize: P ? 28 : 32, fontWeight: 800, whiteSpace: 'nowrap' }}>{a} → <span style={{ color: C.good }}>{b}</span> <span style={{ color: C.good, fontSize: '0.8em' }}>{d}</span></div>
                </div>
              </div>
            );
          })}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 30, maxWidth: P ? 940 : 1600 }}>
          {['cap tool output', 'stable prompt layout', 'longer cache lifetime', 'drop unused tools', 'output budget'].map((t, i) => <Chip key={t} at={80 + i * 6} color={C.account} size={P ? 23 : 26}>{t}</Chip>)}
        </div>
        <Rise at={116}><div style={{ fontSize: P ? 24 : 27, color: C.ink2, marginTop: 24 }}>From Claude Code, Codex, OpenTelemetry or Langfuse traces, with a quality gate on real tasks.</div></Rise>
      </Pad>
      <Source at={30}>aiinfra assess --demo at v0.8.1: a synthetic agent workload</Source>
    </Scene>
  );
};

// 35–43 · What runs where. Figures: aiinfra review --demo at v0.8.1 (the example review file).
export const EHybrid: React.FC = () => {
  const P = usePortrait();
  const rows: [string, string, string, string, boolean][] = [
    ['support-agent', 'api-us', 'ams-neocloud · MI300X', '$17,604', true],
    ['chat-global', 'fra-dc1 · H100', 'api-us', '$171,247', false],
    ['code-assist', 'us-neocloud · Gaudi 3', 'fra-dc1 · H100', '$112,128', false],
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Hybrid Inference Review</Kicker>
        <Title size={P ? 52 : 60}>What should run where, and what breaks your policy.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 24 : 50, marginTop: 34, alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, width: P ? 940 : 1040 }}>
            {rows.map(([w, from, to, save, eu], i) => (
              <Card key={w} at={18 + i * 12} color={eu ? C.bad : C.verify} style={{ padding: '14px 22px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16 }}>
                  <span style={{ fontFamily: MONO, fontSize: P ? 25 : 27, color: C.ink }}>{w}</span>
                  <span style={{ fontSize: P ? 26 : 29, fontWeight: 800, color: C.good, whiteSpace: 'nowrap' }}>{save}/yr</span>
                </div>
                <div style={{ fontSize: P ? 22 : 24, color: C.ink2, marginTop: 4 }}>{from} <span style={{ color: C.muted }}>→</span> <b style={{ color: C.ink }}>{to}</b>{eu ? <span style={{ color: C.bad }}> · EU personal data off a US API</span> : null}</div>
              </Card>
            ))}
          </div>
          <div style={{ display: 'flex', flexDirection: P ? 'row' : 'column', gap: P ? 40 : 28 }}>
            <Rise at={64}><div><div style={{ fontSize: P ? 56 : 66, fontWeight: 800, color: C.good, letterSpacing: -1 }}>$300,980</div><div style={{ fontSize: P ? 22 : 25, color: C.ink2 }}>a year: $704,388 → $403,409</div></div></Rise>
            <Rise at={80}><div><div style={{ fontSize: P ? 56 : 66, fontWeight: 800, color: C.bad, letterSpacing: -1 }}>3</div><div style={{ fontSize: P ? 22 : 25, color: C.ink2 }}>residency violations, two through gateway fallbacks</div></div></Rise>
          </div>
        </div>
        <Rise at={108}><div style={{ fontSize: P ? 25 : 28, color: C.ink2, marginTop: 28 }}>On-prem, neocloud and API on one page, with the source of every number.</div></Rise>
      </Pad>
      <Source at={30}>aiinfra review --demo at v0.8.1: example sites, placeholder prices, not quotes</Source>
    </Scene>
  );
};

// 43–51 · Proof of the hardware. Figures: fleetops contract explain docs/examples/clusterproof/h100-neocloud.yaml and
// gpu-health accept check tests/fixtures/accept at v0.8.1.
export const EProof: React.FC = () => {
  const P = usePortrait();
  const terms: [string, string][] = [
    ['node uptime', '≥ 99.5% a month'],
    ['healthy at once', '≥ 62 of 64 nodes'],
    ['BF16 GEMM', '≥ 600 TFLOPS per GPU'],
    ['NVLink all-reduce', '≥ 350 GB/s'],
  ];
  const nodes: [string, boolean, string][] = [
    ['h100-node-pass', true, 'diag, burn-in, 398 GB/s all-reduce, 8 IB ports'],
    ['h100-node-fail', false, 'GPU 3 memory errors · IB port down · XID 48'],
    ['mi300x-node-pass', true, 'every required check'],
    ['mi300x-node-fail', false, 'all-reduce 252 GB/s, below 304'],
  ];
  const wl = P ? 940 : 660, wr = P ? 940 : 990;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Trust the hardware</Kicker>
        <Title size={P ? 52 : 60}>Prove the cluster you rent, and every node you add.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 20 : 34, marginTop: 32 }}>
          <Card at={16} color={C.plan} style={{ width: wl }}>
            <div style={{ fontFamily: MONO, fontSize: P ? 21 : 22, color: C.plan }}>ClusterProof contract</div>
            <div style={{ fontSize: P ? 34 : 38, fontWeight: 800, letterSpacing: -1, marginTop: 6 }}>64 nodes × 8 H100, 7 terms</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 18px', marginTop: 12 }}>
              {terms.map(([a, b]) => <div key={a} style={{ fontSize: P ? 21 : 22, lineHeight: 1.3 }}><span style={{ color: C.muted }}>{a}</span><br /><b>{b}</b></div>)}
            </div>
            <div style={{ fontSize: P ? 21 : 22, color: C.ink2, marginTop: 12 }}>Each with its credits, checked against hash-chained evidence.</div>
          </Card>
          <Card at={34} color={C.good} style={{ width: wr }}>
            <div style={{ fontFamily: MONO, fontSize: P ? 21 : 22, color: C.good }}>gpu-health accept</div>
            <div style={{ fontSize: P ? 34 : 38, fontWeight: 800, letterSpacing: -1, marginTop: 6 }}>A node joins only if it passes</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
              {nodes.map(([n, ok, why], i) => (
                <Rise key={n} at={50 + i * 10} dy={8}>
                  <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', fontSize: P ? 21 : 22 }}><Badge ok={ok} /><span style={{ fontFamily: MONO, whiteSpace: 'nowrap' }}>{n}</span><span style={{ color: C.ink2 }}>{why}</span></div>
                </Rise>
              ))}
            </div>
          </Card>
        </div>
      </Pad>
      <Source at={30}>An example contract (not a real offer) and test-fixture nodes, NVIDIA and AMD</Source>
    </Scene>
  );
};

// 51–58 · Ready for a security review. Figures: docs/DATA-FLOW.md's network-call table (60 files) at v0.8.1.
export const ESecure: React.FC = () => {
  const P = usePortrait();
  const tiles: [string, string, string][] = [
    ['Sign in with OIDC', 'your identity provider; groups map to roles and tenant scopes', C.verify],
    ['Signed', 'images and binaries, cosign keyless, verified in CI', C.plan],
    ['60 files, every call listed', 'each network call in DATA-FLOW.md, checked against the code on every pull request', C.account],
    ['Air-gapped', 'image bundle, mirror plan and a security review sheet', C.neo],
    ['Nothing phones home', 'no telemetry, no update checks, no licence calls', C.good],
    ['A person approves', 'it decides; every change waits in an approval queue', C.bad],
  ];
  const cols = P ? 2 : 3, w = P ? 455 : 540;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Ready for a security review</Kicker>
        <Title size={P ? 52 : 60}>Built to pass the review, not just the demo.</Title>
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 18, marginTop: 34 }}>
          {tiles.map(([h, l, c], i) => (
            <Card key={h} at={16 + i * 9} color={c} style={{ width: w, padding: '16px 22px' }}>
              <div style={{ fontSize: P ? 28 : 32, fontWeight: 800, letterSpacing: -0.5 }}>{h}</div>
              <div style={{ fontSize: P ? 20 : 22, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{l}</div>
            </Card>
          ))}
        </div>
      </Pad>
    </Scene>
  );
};

// 58–64 · Agent-native. Figures: the MCP server's tools/list (56) and skills/ (9) at v0.8.1.
export const EAgentNative: React.FC = () => {
  const P = usePortrait();
  const stats: [number, string, string][] = [[56, 'MCP tools', C.verify], [9, 'Agent Skills', C.plan], [1, 'query layer, plain English', C.account]];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Agent-native</Kicker>
        <Title size={P ? 54 : 62}>Your agents can run it too.</Title>
        <div style={{ display: 'flex', flexDirection: 'row', gap: P ? 40 : 60, marginTop: 36 }}>
          {stats.map(([n, l, c], i) => (
            <Rise key={l} at={16 + i * 12}>
              <div style={{ fontSize: P ? 104 : 140, fontWeight: 800, color: c, letterSpacing: -4, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{n}</div>
              <div style={{ fontSize: P ? 26 : 34, fontWeight: 700, color: C.ink2, marginTop: 6, maxWidth: P ? 280 : undefined }}>{l}</div>
            </Rise>
          ))}
        </div>
        <div style={{ marginTop: P ? 40 : 44 }}>
          <Terminal at={66} width={P ? 940 : 1380} fontSize={P ? 22 : 28} cps={48} lines={[
            { cmd: 'claude mcp add aiinfra -- npx -y aiinfra-tools mcp' },
            { out: 'size_inference · fleet_ask · hybrid_doctor · inference_residency · …', color: C.plan },
          ]} />
        </div>
      </Pad>
    </Scene>
  );
};

// 64–70 · Checked. TESTS: npm test at the root and in the 8 packages at v0.8.1.
export const TESTS = '1,650';
export const EChecked: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const n = Math.round(interpolate(f, [10, 50], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) * +TESTS.replace(/,/g, ''));
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Checked, and kept current</Kicker>
        <Rise at={6}><div style={{ fontSize: P ? 120 : 150, fontWeight: 800, letterSpacing: -4, fontVariantNumeric: 'tabular-nums', color: C.good }}>{n.toLocaleString('en-US')}</div></Rise>
        <Rise at={14}><div style={{ fontSize: P ? 36 : 44, fontWeight: 700, color: C.ink2 }}>tests across the toolkit, run on every pull request</div></Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 36, maxWidth: P ? 940 : 1600 }}>
          {['45 models', '26 chips from 6 vendors', 'weekly model catalog check', 'weekly upstream format check', 'vLLM · KServe · NVSentinel formats', 'real public cluster traces'].map((t, i) => <Chip key={t} at={60 + i * 6} color={C.verify} size={P ? 23 : 27}>{t}</Chip>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 70–76.5 · Call to action.
export const ECTA: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 64 : 76, fontWeight: 800, letterSpacing: -1.5, lineHeight: 1.1 }}>Run your AI fleet as one system.</div></Rise>
        <div style={{ marginTop: 34 }}>
          <Terminal at={14} width={P ? 940 : 1380} fontSize={P ? 23 : 30} cps={44} lines={[
            { cmd: 'npx aiinfra-tools@0.8.1 demo' },
            { out: 'a plan worth $6,914 a week: waiting for your approval', color: C.plan },
          ]} />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 30 }}>
          <Chip at={60} color={C.neo} size={P ? 24 : 27}>every chip vendor, every site</Chip>
          <Chip at={68} color={C.good} size={P ? 24 : 27}>it decides, a person approves</Chip>
          <Chip at={76} color={C.account} size={P ? 24 : 27}>open source · Apache-2.0</Chip>
        </div>
        <Rise at={92}><div style={{ marginTop: 34, fontFamily: MONO, fontSize: P ? 28 : 34, color: C.ink2 }}>github.com/hardikashah-eng/AIInfraTools</div></Rise>
      </Pad>
    </Scene>
  );
};
