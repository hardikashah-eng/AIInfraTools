// "What's new in 0.7": a 73-second cut about the fleet joining up. The data is already there, in DCGM, NVSentinel,
// Kubernetes, llm-d and the gateway, but each names a GPU its own way; 0.7 joins them and turns the joins into actions.
//   00–04 Hook · 04–09 What it is · 09–17.5 One GPU, five names · 17.5–24.5 DRA · 24.5–32 Multi-tenant QoS
//   32–39.5 Blast radius · 39.5–46.5 Upgrades that break quietly · 46.5–54.5 Governance · 54.5–60.5 Also in 0.7
//   60.5–66.5 Checked · 66.5–73 Call to action
// Every figure comes from running the tools in this repository at v0.7.0 on their bundled examples and test fixtures
// (fleetops/tests/fixtures, inference-ops/examples, gpu-health/tests/fixtures/metrics-lint, hybrid-tracing/examples);
// a line on screen says which. Each scene lays out for landscape (1920×1080) or portrait (1080×1350).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { Chip, Kicker, prog, Rise, Scene, Source, Terminal, Title, usePortrait } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => {
  const P = usePortrait();
  return <AbsoluteFill style={{ padding: P ? '90px 70px 120px' : '80px 120px 120px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>;
};
const Mono: React.FC<{ children: React.ReactNode; color?: string; size?: number }> = ({ children, color = C.ink, size }) => <span style={{ fontFamily: MONO, color, fontSize: size }}>{children}</span>;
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
const Sev: React.FC<{ level: 'critical' | 'high' | 'medium' | 'drain' | 'shift'; children: React.ReactNode }> = ({ level, children }) => {
  const c = { critical: C.bad, high: C.neo, medium: C.account, drain: C.verify, shift: C.bad }[level];
  return <span style={{ padding: '3px 12px', borderRadius: 8, border: `2px solid ${c}`, color: c, fontWeight: 800, fontSize: '0.8em', letterSpacing: 1, whiteSpace: 'nowrap' }}>{children}</span>;
};

// The five sources and what each calls the same GPU (fleetops/tests/impact.test.mjs's store: node-a GPU 2)
const NAMES: { src: string; name: string; color: string }[] = [
  { src: 'DCGM', name: 'node-a / gpu 2', color: C.plan },
  { src: 'NVSentinel', name: 'GPU-a200c1d2e…', color: C.verify },
  { src: 'Kernel log', name: 'PCI 0000:38:00.0', color: C.account },
  { src: 'Kubernetes', name: 'pod serving/chat-0', color: C.neo },
  { src: 'llm-d', name: 'pool chat · tenants', color: C.good },
];

// 00–04 · The hook, drawn in full on frame 0 (the thumbnail).
export const VHook: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene fadeIn={false}>
      <Pad>
        <Kicker color={C.plan} at={0}>AIInfraTools 0.7</Kicker>
        <Title at={0} size={P ? 74 : 88}>A GPU starts throwing XIDs.</Title>
        <Rise at={0}>
          <div style={{ marginTop: P ? 40 : 44, fontSize: P ? 50 : 60, fontWeight: 800, letterSpacing: -1, lineHeight: 1.15 }}>
            Which pool, which tenants, <span style={{ color: C.bad }}>and what do you do?</span>
          </div>
        </Rise>
        <Rise at={0}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: P ? 44 : 50 }}>
            {NAMES.map(s => <div key={s.src} style={{ padding: '12px 22px', borderRadius: 999, border: `2px solid ${s.color}`, color: s.color, fontSize: P ? 26 : 30, fontWeight: 600, background: `${s.color}14` }}>{s.src}</div>)}
          </div>
        </Rise>
      </Pad>
    </Scene>
  );
};

// 04–09 · What it is: on top of what you run.
export const VIntro: React.FC = () => {
  const P = usePortrait();
  const stack = ['DCGM', 'NVSentinel', 'Kubernetes DRA', 'llm-d', 'vLLM', 'SGLang', 'LiteLLM', 'Prometheus', 'Grafana', 'OpenTelemetry'];
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 82 : 96, fontWeight: 800, letterSpacing: -2 }}>AIInfraTools</div></Rise>
        <Rise at={10}><div style={{ fontSize: P ? 40 : 48, fontWeight: 600, color: C.ink2, marginTop: 6, lineHeight: 1.2 }}>The open-source operations toolkit for AI inference fleets.</div></Rise>
        <Rise at={34}>
          <div style={{ fontSize: P ? 40 : 46, fontWeight: 700, marginTop: P ? 46 : 52, lineHeight: 1.2 }}>
            It reads what you already run. <span style={{ color: C.plan }}>Nothing to replace.</span>
          </div>
        </Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: P ? 34 : 38, maxWidth: P ? 940 : 1600 }}>
          {stack.map((t, i) => <Chip key={t} at={54 + i * 4} color={C.verify} size={P ? 24 : 28}>{t}</Chip>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 09–17.5 · One GPU, five names: the sources around one GPU, then joined.
export const VGap: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const joinAt = 130;
  const Wv = P ? 940 : 1680, Hv = P ? 760 : 560, cx = Wv / 2, cy = Hv / 2;
  const r = P ? { x: 300, y: 290 } : { x: 620, y: 205 };
  const pts = NAMES.map((_, i) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / NAMES.length; return { x: cx + r.x * Math.cos(a), y: cy + r.y * Math.sin(a) }; });
  const bw = P ? 330 : 380, bh = 108, j = prog(f, joinAt, 24), pulse = 0.5 + 0.5 * Math.sin(f / 6);
  return (
    <Scene>
      <Pad>
        <Kicker color={C.bad}>The gap</Kicker>
        <Title size={P ? 54 : 60}>One GPU. Five tools. Five different names.</Title>
        <div style={{ marginTop: P ? 26 : 18 }}>
          <svg width={Wv} height={Hv} viewBox={`0 0 ${Wv} ${Hv}`} style={{ overflow: 'visible' }}>
            {pts.map((p, i) => (
              <line key={i} x1={cx} y1={cy} x2={p.x} y2={p.y} opacity={prog(f, 20 + i * 8, 12)} stroke={j > 0 ? C.good : C.line} strokeWidth={j > 0 ? 5 : 3} strokeDasharray={j > 0 ? '0' : '10 10'} strokeOpacity={j > 0 ? 0.6 + 0.4 * pulse : 1} />
            ))}
            {NAMES.map((s, i) => {
              const p = pts[i], o = prog(f, 20 + i * 8, 14);
              return (
                <g key={s.src} opacity={o} transform={`translate(${p.x - bw / 2}, ${p.y - bh / 2})`}>
                  <rect width={bw} height={bh} rx={16} fill={C.panel} stroke={s.color} strokeWidth={3} />
                  <text x={bw / 2} y={44} textAnchor="middle" fontSize={P ? 30 : 34} fontWeight={700} fill={s.color}>{s.src}</text>
                  <text x={bw / 2} y={84} textAnchor="middle" fontSize={P ? 23 : 26} fontFamily={MONO} fill={C.ink2}>{s.name}</text>
                </g>
              );
            })}
            <g opacity={prog(f, 8, 14)} transform={`translate(${cx - 120}, ${cy - 56})`}>
              <rect width={240} height={112} rx={20} fill={C.panel2} stroke={j > 0 ? C.good : C.ink2} strokeWidth={3} />
              {j > 0 && <rect width={240} height={112} rx={20} fill={C.good} opacity={0.14 * j} />}
              <text x={120} y={52} textAnchor="middle" fontSize={P ? 34 : 40} fontWeight={800} fill={C.ink}>{j > 0.5 ? 'one GPU' : '?'}</text>
              <text x={120} y={88} textAnchor="middle" fontSize={P ? 22 : 24} fill={C.ink2}>{j > 0.5 ? 'fleetops' : 'the same one?'}</text>
            </g>
          </svg>
        </div>
        <Rise at={joinAt + 20}><div style={{ fontSize: P ? 34 : 40, fontWeight: 800, color: C.good, marginTop: P ? 16 : 6 }}>0.7 joins them: UUID, PCI address, pod, pool, tenant.</div></Rise>
      </Pad>
    </Scene>
  );
};

// 17.5–24.5 · Kubernetes DRA. Figures: fleetops dra fleetops/tests/fixtures/dra.json.
export const VDra: React.FC = () => {
  const P = usePortrait();
  const rows: [string, React.ReactNode, string][] = [
    ['16 / 19', 'GPUs free across 3 nodes, MIG partitions counted against their GPU', C.good],
    ['✗ 8 GPUs', <>training claim waits: <b style={{ color: C.ink }}>the most free on one node is 7</b> (node-c)</>, C.bad],
    ['gone', <>pod ranker-0 holds node-c/gpu-7, which <b style={{ color: C.ink }}>no ResourceSlice publishes</b> any more</>, C.neo],
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>Kubernetes DRA</Kicker>
        <Title size={P ? 54 : 62}>With DRA, the claims say which pod holds which GPU.</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, marginTop: 36, maxWidth: P ? 940 : 1560 }}>
          {rows.map(([v, l, c], i) => (
            <Card key={v} at={22 + i * 14} color={c} style={{ display: 'flex', alignItems: 'center', gap: 28, padding: '16px 26px' }}>
              <div style={{ fontSize: P ? 38 : 48, fontWeight: 800, color: c, minWidth: P ? 200 : 250, whiteSpace: 'nowrap' }}>{v}</div>
              <div style={{ fontSize: P ? 25 : 30, color: C.ink2, lineHeight: 1.3 }}>{l}</div>
            </Card>
          ))}
        </div>
        <Rise at={82}><div style={{ fontSize: P ? 28 : 32, fontWeight: 700, color: C.ink2, marginTop: 26 }}>Every pod's GPUs by UUID and PCI address: <span style={{ color: C.ink }}>the join to DCGM, NVSentinel and kernel logs.</span></div></Rise>
        <Cmd at={100}>{P ? 'fleetops dra dra.json' : 'fleetops dra dra.json      # kubectl get resourceslices,resourceclaims,… -o json'}</Cmd>
      </Pad>
      <Source at={30}>Test fixture in the shapes of Kubernetes resource.k8s.io/v1 and NVIDIA's DRA driver v25.12</Source>
    </Scene>
  );
};

// 24.5–32 · Multi-tenant QoS. Figures: fleetops qos on fleetops/tests/fixtures/epp-{before,after}.prom (5 minutes).
export const VQos: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const bands: [string, number, number, string][] = [['premium · 100', 940, 40, C.verify], ['free · 0', 3204, 200, C.plan], ['batch · −10', 620, 120, C.muted]];
  const maxW = P ? 560 : 700, max = 3204;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.neo}>Multi-tenant QoS on llm-d</Kicker>
        <Title size={P ? 54 : 60}>Is premium traffic shed while free traffic is served?</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 26 : 60, marginTop: 34, alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {bands.map(([l, n, s, c], i) => {
              const p = prog(f, 18 + i * 10, 22);
              return (
                <div key={l}>
                  <div style={{ fontSize: P ? 23 : 25, color: C.ink2, marginBottom: 6 }}>{l}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                    <div style={{ display: 'flex', height: 40, width: Math.max(maxW * n / max, 60) * p, borderRadius: 8, overflow: 'hidden' }}>
                      <div style={{ flex: n - s, background: c }} /><div style={{ flex: Math.max(s, n * 0.02), background: C.bad }} />
                    </div>
                    <div style={{ fontSize: P ? 26 : 30, fontWeight: 700, opacity: p, whiteSpace: 'nowrap' }}>{n.toLocaleString('en-US')} in · <span style={{ color: C.bad }}>{s} shed</span></div>
                  </div>
                </div>
              );
            })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: P ? 940 : 780 }}>
            {([
              ['critical', 'embed: no ready endpoints. An outage, not backpressure.'],
              ['high', 'premium lost 40 while lower bands got 3,500 through.'],
              ['high', 'Shedding at saturation 0.62: the limits, not the GPUs.'],
              ['medium', 'Tenant gamma: 9% of requests, 75% of the drops.'],
            ] as ['critical' | 'high' | 'medium', string][]).map(([lv, t], i) => (
              <Rise key={t} at={60 + i * 12} dy={10}>
                <div style={{ display: 'flex', gap: 14, alignItems: 'baseline', fontSize: P ? 24 : 27, lineHeight: 1.3 }}><Sev level={lv}>{lv.toUpperCase()}</Sev><span>{t}</span></div>
              </Rise>
            ))}
          </div>
        </div>
        <Cmd at={120}>{P ? 'fleetops qos epp.prom --before earlier.prom' : 'fleetops qos epp-metrics.prom --before earlier.prom --window 300'}</Cmd>
      </Pad>
      <Source at={30}>Test fixture: two endpoint-picker scrapes in llm-d router v1.1.0's metric names</Source>
    </Scene>
  );
};

// 32–39.5 · Blast radius. Figures: fleetops impact on the store fleetops/tests/impact.test.mjs seeds.
export const VImpact: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const chain: [string, string, string][] = [['GPU-a200c1d2e…', 'xid94 · NVSentinel', C.verify], ['node-a / gpu 2', 'by UUID', C.plan], ['pod chat-0', 'placement', C.neo], ['pool chat', '1 of 2 replicas left', C.good]];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>fleetops impact</Kicker>
        <Title size={P ? 54 : 60}>From one bad GPU to who is hurt, and the safe move.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 10 : 0, marginTop: 38 }}>
          {chain.map(([a, b, c], i) => (
            <React.Fragment key={a}>
              <Card at={18 + i * 12} color={c} style={{ width: P ? 520 : 330, padding: '14px 20px' }}>
                <div style={{ fontFamily: MONO, fontSize: P ? 25 : 27, color: C.ink, whiteSpace: 'nowrap' }}>{a}</div>
                <div style={{ fontSize: P ? 21 : 22, color: C.muted, marginTop: 4 }}>{b}</div>
              </Card>
              {i < chain.length - 1 && <div style={{ fontSize: 40, color: C.line, padding: P ? '0 0 0 30px' : '0 14px', opacity: prog(f, 24 + i * 12, 10) }}>{P ? '↓' : '→'}</div>}
            </React.Fragment>
          ))}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 34 }}>
          <Rise at={74}><div style={{ fontSize: P ? 27 : 32, lineHeight: 1.35 }}><Sev level="drain">DRAIN</Sev>{'  '}node-a/2 through gpu-health's approvals: <b>chat keeps 1 of 2 replicas.</b></div></Rise>
          <Rise at={94}><div style={{ fontSize: P ? 27 : 32, lineHeight: 1.35 }}><Sev level="shift">SHIFT FIRST</Sev>{'  '}node-a/5 fell off the bus, and embed-0 has <b>no other replica</b>: move its traffic, then drain.</div></Rise>
        </div>
        <Rise at={120}><div style={{ fontSize: P ? 25 : 28, color: C.ink2, marginTop: 26 }}>A GPU or MIG UUID, node, pod, job or pool. Read-only: a person takes the action.</div></Rise>
      </Pad>
      <Source at={30}>The store fleetops/tests/impact.test.mjs seeds: DCGM, DRA, kernel and NVSentinel records</Source>
    </Scene>
  );
};

// 39.5–46.5 · Upgrades that break quietly. Figures: inference-ops/examples (vllm-preflight, sglang-upgrade.json) and
// gpu-health metrics-lint on gpu-health/tests/fixtures/metrics-lint.
export const VUpgrade: React.FC = () => {
  const P = usePortrait();
  const tiles: [string, string, string, string][] = [
    ['inference vllm-preflight', 'vLLM 0.34: blocked', '1 blocking, 5 warnings across 3 engines: Model Runner V1 removed, KV block size 16 → 64', C.plan],
    ['inference sglang-preflight', 'SGLang 1.0: blocked', '2 removed settings: a CUDA-graph flag and an attention backend, each with its replacement', C.neo],
    ['gpu-health metrics-lint', '12 broken queries', 'of 24 in a dashboard and alert rules: dcgm-exporter renamed GPU_UTIL to GPU_UTIL_RATIO', C.account],
  ];
  const w = P ? 940 : 520;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Upgrades that break quietly</Kicker>
        <Title size={P ? 54 : 60}>Know what an upgrade breaks before you roll it.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: 22, marginTop: 38 }}>
          {tiles.map(([cmd, v, l, c], i) => (
            <Card key={cmd} at={18 + i * 14} color={c} style={{ width: w }}>
              <div style={{ fontFamily: MONO, fontSize: P ? 21 : 22, color: c }}>{cmd}</div>
              <div style={{ fontSize: P ? 40 : 44, fontWeight: 800, letterSpacing: -1, marginTop: 8, whiteSpace: 'nowrap' }}>{v}</div>
              <div style={{ fontSize: P ? 22 : 24, color: C.ink2, marginTop: 8, lineHeight: 1.35 }}>{l}</div>
            </Card>
          ))}
        </div>
        <Rise at={86}><div style={{ fontSize: P ? 30 : 36, fontWeight: 800, marginTop: 32 }}>A blank Grafana panel <span style={{ color: C.bad }}>looks like an idle GPU.</span></div></Rise>
      </Pad>
      <Source at={30}>Bundled examples and test fixtures; each finding links the upstream change</Source>
    </Scene>
  );
};

// 46.5–54.5 · Governance for hybrid inference. Figures: inference-ops/examples (policy, keys, bom, evidence, exit) and
// aiinfra hybrid lint on hybrid-tracing/examples/lint-trace.json.
export const VGovern: React.FC = () => {
  const P = usePortrait();
  const tiles: [string, string, string, string][] = [
    ['inference policy', '7 errors', 'unpinned image, wildcard model, EU data leaving the EU', C.bad],
    ['inference keys', '2 keys', 'can send EU personal data to models their teams are not cleared for', C.neo],
    ['inference bom', '1 model, 2 versions', 'Llama 3.3 70B on vLLM 0.11.2 and 0.10.1, one revision unpinned', C.account],
    ['inference exit', 'not ready', 'tools-agent runs only on OpenAI: no other path', C.bad],
    ['hybrid lint', '8 errors', 'prompts, an email and a card number captured in traces', C.verify],
    ['inference evidence', 'signed pack', 'mapped to ISO/IEC 42001, SOC 2 and NIST AI RMF', C.good],
  ];
  const cols = P ? 2 : 3, w = P ? 455 : 540;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Governance across the hybrid fleet</Kicker>
        <Title size={P ? 52 : 58}>What runs where, who can call it, and what leaks.</Title>
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 18, marginTop: 34 }}>
          {tiles.map(([name, v, l, c], i) => (
            <Card key={name} at={16 + i * 9} color={c} style={{ width: w, padding: '16px 22px' }}>
              <div style={{ fontFamily: MONO, fontSize: 21, color: c }}>{name}</div>
              <div style={{ fontSize: P ? 34 : 40, fontWeight: 800, letterSpacing: -1, marginTop: 6, whiteSpace: 'nowrap' }}>{v}</div>
              <div style={{ fontSize: P ? 20 : 22, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{l}</div>
            </Card>
          ))}
        </div>
      </Pad>
      <Source at={30}>Bundled examples; the advisory, gateway and keys are examples</Source>
    </Scene>
  );
};

// 54.5–60.5 · Also in 0.7.
export const VMore: React.FC = () => {
  const P = usePortrait();
  const items: [string, string][] = [
    ['fleetops disagg', 'prefill/decode health from DisaggregatedSets: stranded GPUs, mixed revisions'],
    ['gpu-health change control', 'N different people must approve an action'],
    ['Path Doctor in the browser', 'and over MCP: which hop took the time'],
    ['Upstream formats', 'LWS v1.1 DisaggregatedSet schema, NVSentinel v1.35 fault rules'],
    ['Model catalog', 'Qwen4, Gemma 4 26B-A4B, AMD MI450X; nested sparse attention read right'],
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Also in 0.7</Kicker>
        <div style={{ display: 'flex', flexDirection: 'column', gap: P ? 14 : 16, marginTop: 24 }}>
          {items.map(([a, b], i) => (
            <Rise key={a} at={10 + i * 10} dy={12}>
              <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 2 : 24, alignItems: P ? 'flex-start' : 'baseline', fontSize: P ? 28 : 34 }}>
                <span style={{ fontWeight: 800, color: C.ink, minWidth: P ? 0 : 520 }}>{a}</span>
                <span style={{ color: C.ink2, fontSize: P ? 24 : 29 }}>{b}</span>
              </div>
            </Rise>
          ))}
        </div>
      </Pad>
    </Scene>
  );
};

// 60.5–66.5 · Checked. Figures: npm test at the root and in the 8 packages at v0.7.0 (TESTS), the fixtures' upstream sources.
export const TESTS = '858';
export const VChecked: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const n = Math.round(interpolate(f, [10, 50], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) * +TESTS.replace(/,/g, ''));
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Checked against the real formats</Kicker>
        <Rise at={6}><div style={{ fontSize: P ? 120 : 150, fontWeight: 800, letterSpacing: -4, fontVariantNumeric: 'tabular-nums', color: C.good }}>{n.toLocaleString('en-US')}</div></Rise>
        <Rise at={14}><div style={{ fontSize: P ? 36 : 44, fontWeight: 700, color: C.ink2 }}>tests across the toolkit, run on every pull request</div></Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 36, maxWidth: P ? 940 : 1600 }}>
          {['LWS v1.1 CRD schema', 'llm-d router v1.1 metrics', 'NVIDIA DRA driver v25.12', 'dcgm-exporter 4.10 scrape', 'OTel GenAI conventions', 'a real LiteLLM gateway'].map((t, i) => <Chip key={t} at={60 + i * 6} color={C.verify} size={P ? 23 : 27}>{t}</Chip>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 66.5–73 · Call to action.
export const VCTA: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 64 : 76, fontWeight: 800, letterSpacing: -1.5, lineHeight: 1.1 }}>Run the fleet as one system.</div></Rise>
        <div style={{ marginTop: 34 }}>
          <Terminal at={14} width={P ? 940 : 1380} fontSize={P ? 23 : 30} cps={44} lines={[
            { cmd: P ? 'npx aiinfra-tools@0.7.0 fleetops impact GPU-…' : 'npx aiinfra-tools@0.7.0 fleetops impact GPU-a200c1d2e…' },
            { out: 'DRAIN: chat keeps 1 of 2 replica(s)', color: C.plan },
          ]} />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 30 }}>
          <Chip at={60} color={C.verify} size={P ? 24 : 27}>every command over MCP</Chip>
          <Chip at={68} color={C.good} size={P ? 24 : 27}>read-only: it decides, a person approves</Chip>
          <Chip at={76} color={C.account} size={P ? 24 : 27}>open source · Apache-2.0</Chip>
        </div>
        <Rise at={92}><div style={{ marginTop: 34, fontFamily: MONO, fontSize: P ? 28 : 34, color: C.ink2 }}>github.com/hardikashah-eng/AIInfraTools</div></Rise>
      </Pad>
    </Scene>
  );
};
