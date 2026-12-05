// "What's new in 0.6": a 79-second cut about planning across a hybrid fleet: on-prem, neoclouds, cloud regions and
// API providers behind one gateway. The engines and the gateway each optimize inside their own box; the gaps are
// between them.
//   00–04 Hook · 04–09.5 What it is · 09.5–18.5 The gap · 18.5–25.5 Spillover · 25.5–32 Residency · 32–38.5 Failure domains
//   38.5–45 Cold starts · 45–51.5 Drift · 51.5–57.5 Path Doctor · 57.5–64.5 Inside each site · 64.5–72.5 Checked
//   72.5–79 Call to action
// Every figure comes from running the tools in this repository at v0.6.0 on their bundled examples
// (inference-ops/examples, hybrid-tracing/examples), and the lab's from its CI run on main (validation/hybrid-lab);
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
  return <div style={{ opacity: p, transform: `translateY(${(1 - p) * 24}px)`, background: C.panel, border: `1px solid ${C.line}`, borderTop: `5px solid ${color}`, borderRadius: 16, padding: '20px 24px', ...style }}>{children}</div>;
};

// ---- the hybrid map: four sites around a gateway, drawn in one SVG so the edges meet the boxes
const SITES = [
  { id: 'onprem', name: 'On-prem DC', sub: 'vLLM · llm-d', color: C.plan },
  { id: 'neo', name: 'Neocloud', sub: 'vLLM on rented GPUs', color: C.neo },
  { id: 'cloud', name: 'Cloud region', sub: 'KServe · managed GPUs', color: C.verify },
  { id: 'api', name: 'API provider', sub: 'by the token', color: C.account },
];
const GAPS = ['Where does overflow go?', 'Does a fallback leave the EU?', 'What survives a site going down?', 'Same model, same settings?', 'How fast can it add a replica?'];

const HybridMap: React.FC<{ at: number; gapsAt: number; width: number; portrait: boolean }> = ({ at, gapsAt, width, portrait }) => {
  const f = useCurrentFrame();
  const Wv = portrait ? 940 : 1680, Hv = portrait ? 700 : 560;
  const gw = { x: Wv / 2, y: Hv / 2 };
  const pos = portrait
    ? [{ x: 210, y: 110 }, { x: Wv - 210, y: 110 }, { x: 210, y: Hv - 110 }, { x: Wv - 210, y: Hv - 110 }]
    : [{ x: 230, y: 110 }, { x: Wv - 230, y: 110 }, { x: 230, y: Hv - 110 }, { x: Wv - 230, y: Hv - 110 }];
  const bw = portrait ? 340 : 380, bh = 120;
  const pulse = 0.5 + 0.5 * Math.sin(f / 7);
  return (
    <svg width={width} height={(width * Hv) / Wv} viewBox={`0 0 ${Wv} ${Hv}`} style={{ overflow: 'visible' }}>
      {pos.map((p, i) => {
        const o = prog(f, at + 6 + i * 5, 14), g = prog(f, gapsAt + i * 4, 12);
        return (
          <g key={i} opacity={o}>
            <line x1={gw.x} y1={gw.y} x2={p.x} y2={p.y} stroke={g > 0 ? C.bad : C.line} strokeWidth={4} strokeDasharray="10 10" strokeOpacity={g > 0 ? 0.5 + 0.5 * pulse : 1} />
            {g > 0 && <circle cx={(gw.x + p.x) / 2} cy={(gw.y + p.y) / 2} r={22 * g} fill={C.bg} stroke={C.bad} strokeWidth={3} />}
            {g > 0 && <text x={(gw.x + p.x) / 2} y={(gw.y + p.y) / 2 + 10} textAnchor="middle" fontSize={30 * g} fontWeight={800} fill={C.bad}>?</text>}
          </g>
        );
      })}
      {SITES.map((s, i) => {
        const p = pos[i], o = prog(f, at + i * 5, 14);
        return (
          <g key={s.id} opacity={o} transform={`translate(${p.x - bw / 2}, ${p.y - bh / 2})`}>
            <rect width={bw} height={bh} rx={18} fill={C.panel} stroke={s.color} strokeWidth={3} />
            <text x={bw / 2} y={54} textAnchor="middle" fontSize={portrait ? 34 : 40} fontWeight={700} fill={C.ink}>{s.name}</text>
            <text x={bw / 2} y={94} textAnchor="middle" fontSize={portrait ? 24 : 29} fill={C.ink2}>{s.sub}</text>
          </g>
        );
      })}
      <g opacity={prog(f, at, 14)} transform={`translate(${gw.x - 150}, ${gw.y - 58})`}>
        <rect width={300} height={116} rx={20} fill={C.panel2} stroke={C.ink2} strokeWidth={3} />
        <text x={150} y={54} textAnchor="middle" fontSize={portrait ? 34 : 40} fontWeight={800} fill={C.ink}>Gateway</text>
        <text x={150} y={92} textAnchor="middle" fontSize={portrait ? 24 : 29} fill={C.ink2}>LiteLLM</text>
      </g>
    </svg>
  );
};

// 00–04 · The hook, drawn in full on frame 0 (the thumbnail).
export const RHook: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene fadeIn={false}>
      <Pad>
        <Kicker color={C.neo} at={0}>AIInfraTools 0.6</Kicker>
        <Title at={0} size={P ? 74 : 88}>Your inference runs on-prem, on neoclouds and on APIs.</Title>
        <Rise at={0}>
          <div style={{ marginTop: P ? 40 : 44, fontSize: P ? 50 : 60, fontWeight: 800, letterSpacing: -1, lineHeight: 1.15 }}>
            Your tools each see <span style={{ color: C.bad }}>one of them.</span>
          </div>
        </Rise>
        <Rise at={0}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: P ? 44 : 50 }}>
            {SITES.map(s => <div key={s.id} style={{ padding: '12px 22px', borderRadius: 999, border: `2px solid ${s.color}`, color: s.color, fontSize: P ? 26 : 30, fontWeight: 600, background: `${s.color}14` }}>{s.name}</div>)}
          </div>
        </Rise>
      </Pad>
    </Scene>
  );
};

// 04–09.5 · What it is, and that it plans on top of the serving stack you run.
export const RIntro: React.FC = () => {
  const P = usePortrait();
  const stack = ['vLLM', 'llm-d', 'KServe', 'LiteLLM', 'Prometheus', 'DCGM', 'Kubernetes', 'MIG'];
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 82 : 96, fontWeight: 800, letterSpacing: -2 }}>AIInfraTools</div></Rise>
        <Rise at={10}><div style={{ fontSize: P ? 40 : 48, fontWeight: 600, color: C.ink2, marginTop: 6, lineHeight: 1.2 }}>The open-source optimization toolkit for AI infrastructure.</div></Rise>
        <Rise at={36}>
          <div style={{ fontSize: P ? 40 : 46, fontWeight: 700, marginTop: P ? 46 : 52, lineHeight: 1.2 }}>
            Built on top of the tools you already run. <span style={{ color: C.plan }}>Not a replacement.</span>
          </div>
        </Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: P ? 34 : 38, maxWidth: P ? 940 : 1500 }}>
          {stack.map((t, i) => <Chip key={t} at={60 + i * 4} color={C.verify} size={P ? 24 : 28}>{t}</Chip>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 09.5–18.5 · The gap: the engines and the gateway optimize inside their boxes; the questions sit on the seams.
export const RGap: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const gapsAt = 70;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.bad}>The gap</Kicker>
        <Title size={P ? 54 : 60}>Each engine tunes its own site. Nobody plans across them.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 24 : 40, marginTop: P ? 34 : 30 }}>
          <HybridMap at={10} gapsAt={gapsAt} width={P ? 940 : 1160} portrait={P} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: P ? 10 : 14 }}>
            {GAPS.map((g, i) => (
              <Rise key={g} at={gapsAt + 10 + i * 12} dy={12}>
                <div style={{ fontSize: P ? 28 : 31, fontWeight: 600, color: C.ink, display: 'flex', gap: 14, alignItems: 'center', whiteSpace: 'nowrap' }}>
                  <span style={{ color: C.bad, fontWeight: 800 }}>?</span>{g}
                </div>
              </Rise>
            ))}
            <Rise at={gapsAt + 90}><div style={{ fontSize: P ? 34 : 38, fontWeight: 800, color: C.plan, marginTop: 14, opacity: interpolate(f, [gapsAt + 90, gapsAt + 105], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) }}>0.6 answers each, from data you have.</div></Rise>
          </div>
        </div>
      </Pad>
    </Scene>
  );
};

// 18.5–25.5 · Spillover. Figures: inference-ops/examples/spill.sh (a week of hourly demand, 70B chat, 16 req/s on-prem).
export const RSpill: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const bars: [string, number, string][] = [['Overflow to the API', 69082, C.account], ['On-demand neocloud, rest to the API', 20417, C.good]];
  const maxW = P ? 560 : 760;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.neo}>Spillover</Kicker>
        <Title size={P ? 56 : 62}>When on-prem is full, where should the rest go?</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 30 : 60, marginTop: 40, alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
            {bars.map(([l, v, c], i) => {
              const p = prog(f, 20 + i * 14, 24);
              return (
                <div key={l}>
                  <div style={{ fontSize: P ? 24 : 26, color: C.ink2, marginBottom: 8 }}>{l}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
                    <div style={{ height: 46, width: (maxW * v / 69082) * p, background: c, borderRadius: 8 }} />
                    <div style={{ fontSize: P ? 34 : 40, fontWeight: 800, opacity: p, fontVariantNumeric: 'tabular-nums' }}>${Math.round(v * p).toLocaleString('en-US')}<span style={{ fontSize: 22, color: C.muted, fontWeight: 500 }}> /yr</span></div>
                  </div>
                </div>
              );
            })}
            <Rise at={60}><div style={{ fontSize: P ? 30 : 34, fontWeight: 800, color: C.good }}>$48,665 a year less, and one more on-prem replica isn't worth buying.</div></Rise>
          </div>
          <Card at={80} color={C.neo} style={{ width: P ? 940 : 640 }}>
            <div style={{ fontSize: 22, color: C.muted, marginBottom: 10, textTransform: 'uppercase', letterSpacing: 2, fontWeight: 700 }}>The LiteLLM group it writes</div>
            <div style={{ fontFamily: MONO, fontSize: P ? 22 : 23, lineHeight: 1.55, color: C.ink2, whiteSpace: 'pre' }}>
              {'- dc1        '}<Mono color={C.plan}>order: 1</Mono>{'  rpm: 864\n'}
              {'- neocloud   '}<Mono color={C.neo}>order: 2</Mono>{'  rpm: 960\n'}
              {'- api        '}<Mono color={C.account}>order: 3</Mono>{'\n'}
              {'routing_strategy: '}<Mono color={C.good}>usage-based-routing-v2</Mono>
            </div>
          </Card>
        </div>
        <Cmd at={100}>{P ? 'aiinfra inference spill --demand d.csv --options s.yaml' : 'aiinfra inference spill --demand demand.csv --options spill.yaml --litellm-out litellm.yaml'}</Cmd>
      </Pad>
      <Source at={30}>Bundled example: a week of hourly demand; example prices</Source>
    </Scene>
  );
};

/** One gateway path, from a group to a deployment, with its region and verdict. */
const PathRow: React.FC<{ at: number; from: string; via?: string; to: string; region: string; ok: boolean }> = ({ at, from, via, to, region, ok }) => {
  const P = usePortrait();
  return (
    <Rise at={at} dy={14}>
      <div style={{ display: 'flex', flexWrap: P ? 'wrap' : 'nowrap', alignItems: 'center', gap: 14, fontSize: P ? 25 : 30, padding: '14px 22px', background: C.panel, border: `1px solid ${ok ? C.line : C.bad}`, borderRadius: 14 }}>
        <Mono color={C.ink}>{from}</Mono>
        {via && <><span style={{ color: C.bad }}>⇢ fallback</span><Mono color={C.ink}>{via}</Mono></>}
        <span style={{ color: C.muted }}>→</span><Mono color={C.ink2}>{to}</Mono>
        <span style={{ marginLeft: P ? 0 : 'auto', padding: '4px 14px', borderRadius: 999, border: `2px solid ${ok ? C.good : C.bad}`, color: ok ? C.good : C.bad, fontWeight: 700, whiteSpace: 'nowrap' }}>{region} {ok ? '✓' : '✗'}</span>
      </div>
    </Rise>
  );
};

// 25.5–32 · Residency. Figures: inference-ops/examples/residency.sh.
export const RResidency: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad>
        <Kicker color={C.bad}>Data residency</Kicker>
        <Title size={P ? 54 : 62}>The primary stays in the EU. The fallback doesn't.</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 38, width: P ? 940 : 1500 }}>
          <PathRow at={20} from="support-agent" to="fra-dc1 on-prem" region="fra-dc1" ok />
          <PathRow at={30} from="support-agent" to="Bedrock" region="eu-central-1" ok />
          <PathRow at={50} from="support-agent" via="chat-global" to="Bedrock" region="us-east-1" ok={false} />
          <PathRow at={60} from="support-agent" via="chat-global" to="openai/gpt-4.1" region="us" ok={false} />
        </div>
        <Rise at={86}><div style={{ fontSize: P ? 30 : 34, fontWeight: 700, color: C.ink2, marginTop: 30 }}>Every path, fallbacks, aliases and wildcards included. <span style={{ color: C.ink }}>A CI check that fails on a leak.</span></div></Rise>
        <Cmd at={100}>{P ? 'aiinfra inference residency --config c.yaml --policy p.yaml' : 'aiinfra inference residency --config litellm.yaml --policy residency.yaml --fail'}</Cmd>
      </Pad>
      <Source at={30}>Bundled example gateway config and policy</Source>
    </Scene>
  );
};

// 32–38.5 · Failure domains. Figures: inference-ops/examples/survive.sh.
export const RSurvive: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const maxW = P ? 560 : 1100;
  const bar = (at: number, label: string, v: number, color: string) => {
    const p = prog(f, at, 22);
    return (
      <div style={{ marginTop: 18 }}>
        <div style={{ fontSize: P ? 24 : 27, color: C.ink2, marginBottom: 8 }}>{label}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <div style={{ height: 44, width: (maxW * v / 40) * p, background: color, borderRadius: 8 }} />
          <div style={{ fontSize: P ? 34 : 40, fontWeight: 800, opacity: p }}>{(v * p).toFixed(0)} req/s</div>
        </div>
      </div>
    );
  };
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Failure domains</Kicker>
        <Title size={P ? 54 : 62}>If a whole site goes down, is what's left enough?</Title>
        <div style={{ marginTop: 26 }}>
          {bar(20, 'chat-70b at peak', 40, C.ink2)}
          {bar(36, 'left with site dc1 down', 23, C.bad)}
          {bar(70, '… with 3 more replicas at the neocloud', 47, C.good)}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 30 }}>
          <Chip at={96} color={C.account} size={P ? 23 : 26}>every site, zone and provider down</Chip>
          <Chip at={104} color={C.account} size={P ? 23 : 26}>a shared power feed, too</Chip>
          <Chip at={112} color={C.bad} size={P ? 23 : 26}>"can't fix: add another domain"</Chip>
        </div>
      </Pad>
      <Source at={30}>Bundled example fleet: three models over two data centres, a neocloud and two APIs</Source>
    </Scene>
  );
};

// 38.5–45 · Cold starts. Figures: inference-ops/examples/coldstart.sh (Llama 3.3 70B, 70.6 GB of fp8 weights).
export const RColdstart: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const rows: { site: string; parts: [string, number, string][] }[] = [
    { site: 'dc1 (on-prem)', parts: [['weights', 58.8, C.plan], ['engine start', 60, C.verify]] },
    { site: 'neocloud', parts: [['node', 240, C.neo], ['image', 28, C.account], ['weights', 28.2, C.plan], ['engine start', 75, C.verify]] },
    { site: 'cloud region', parts: [['node', 420, C.neo], ['weights', 14.1, C.plan], ['engine start', 75, C.verify]] },
  ];
  const total = (r: { parts: [string, number, string][] }) => r.parts.reduce((a, p) => a + p[1], 0);
  const scale = (P ? 760 : 1180) / 510;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Cold starts</Kicker>
        <Title size={P ? 54 : 62}>How fast each site can add a replica, and where the time goes.</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 22, marginTop: 40 }}>
          {rows.map((r, i) => {
            const p = prog(f, 20 + i * 12, 26);
            return (
              <div key={r.site} style={{ display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 8 : 24 }}>
                <div style={{ width: P ? 'auto' : 260, fontSize: P ? 26 : 30, fontWeight: 700 }}>{r.site}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                  <div style={{ display: 'flex', height: 56, width: total(r) * scale * p, overflow: 'hidden', borderRadius: 8 }}>
                    {r.parts.map(([n, s, c]) => <div key={n} style={{ width: s * scale, flexShrink: 0, background: c, borderRight: `2px solid ${C.bg}`, fontSize: 18, color: C.bg, fontWeight: 700, display: 'flex', alignItems: 'center', paddingLeft: 8, overflow: 'hidden', whiteSpace: 'nowrap' }}>{s * scale > 90 ? n : ''}</div>)}
                  </div>
                  <div style={{ fontSize: P ? 30 : 36, fontWeight: 800, opacity: p, whiteSpace: 'nowrap' }}>{(total(r) / 60).toFixed(1)} min</div>
                </div>
              </div>
            );
          })}
        </div>
        <Rise at={56}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, marginTop: 26, fontSize: P ? 22 : 24, color: C.ink2 }}>
            {([['node', C.neo], ['image', C.account], ['weights', C.plan], ['engine start', C.verify]] as [string, string][]).map(([n, c]) => <span key={n} style={{ display: 'flex', alignItems: 'center', gap: 10 }}><span style={{ width: 18, height: 18, borderRadius: 4, background: c }} />{n}</span>)}
          </div>
        </Rise>
        <Rise at={70}><div style={{ fontSize: P ? 30 : 34, fontWeight: 700, color: C.ink2, marginTop: 30, lineHeight: 1.3 }}>In the cloud the wait is the node, not the weights. <span style={{ color: C.ink }}>It prices six ways to be ready and picks the cheapest that meets your target.</span></div></Rise>
      </Pad>
      <Source at={30}>Bundled example sites; bandwidths and node times are examples</Source>
    </Scene>
  );
};

// 45–51.5 · Drift. Figures: inference-ops/examples/drift.sh.
export const RDrift: React.FC = () => {
  const P = usePortrait();
  const rows: [string, string, string, string, boolean][] = [
    ['tool_call_parser', 'llama3_json', '(default)', 'pythonic', true],
    ['enable_auto_tool_choice', 'true', '(default)', 'true', true],
    ['max_model_len', '131072', '32768', '131072', true],
    ['kv_cache_dtype', '(default)', 'fp8', 'auto', false],
  ];
  const cw = P ? [330, 190, 150, 170] : [460, 260, 220, 240];
  const cell = (t: string, w: number, color = C.ink2, bold = false) => <div style={{ width: w, fontFamily: MONO, fontSize: P ? 21 : 26, color, fontWeight: bold ? 700 : 400 }}>{t}</div>;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>Config drift</Kicker>
        <Title size={P ? 54 : 62}>One model group. Three sites. Three different engines.</Title>
        <Rise at={16}>
          <div style={{ marginTop: 36, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 16, padding: '18px 26px', display: 'inline-block' }}>
            <div style={{ display: 'flex', paddingBottom: 10, borderBottom: `1px solid ${C.line}` }}>
              {cell('setting', cw[0], C.muted)}{cell('dc1', cw[1], C.plan, true)}{cell('neocloud', cw[2], C.neo, true)}{cell('cloud', cw[3], C.verify, true)}
            </div>
            {rows.map(([k, a, b, c, hot], i) => (
              <Rise key={k} at={30 + i * 10} dy={8}>
                <div style={{ display: 'flex', padding: '10px 0', borderBottom: i < rows.length - 1 ? `1px solid ${C.line}55` : 'none' }}>
                  {cell(k, cw[0], hot ? C.ink : C.ink2, hot)}{cell(a, cw[1])}{cell(b, cw[2], hot ? C.bad : C.account, hot)}{cell(c, cw[3], k === 'tool_call_parser' ? C.account : C.ink2)}
                </div>
              </Rise>
            ))}
          </div>
        </Rise>
        <Rise at={80}><div style={{ fontSize: P ? 34 : 40, fontWeight: 800, marginTop: 34, lineHeight: 1.2 }}>Agents break <span style={{ color: C.bad }}>only when traffic spills.</span></div></Rise>
        <Cmd at={96}>{P ? 'aiinfra inference drift --site dc1=… --site cloud=…' : 'aiinfra inference drift --site dc1=deploy.yaml --site cloud=args.txt,metrics.prom --fail'}</Cmd>
      </Pad>
      <Source at={30}>Bundled example: a manifest, a command line and a /metrics scrape</Source>
    </Scene>
  );
};

// 51.5–57.5 · Path Doctor. Figures: hybrid-tracing/examples/path-evidence.json (example-1: 190 ms to first content,
// 150 ms of it a failed on-prem attempt).
export const RDoctor: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const W0 = P ? 880 : 1400, k = W0 / 190;
  const segs: [string, number, number, string][] = [['on-prem attempt failed', 0, 150, C.bad], ['fallback', 150, 40, C.good]];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Hybrid Path Doctor</Kicker>
        <Title size={P ? 54 : 62}>A slow first token. Which hop took the time?</Title>
        <div style={{ marginTop: 44, position: 'relative', height: 120, width: W0 }}>
          {segs.map(([n, x, w, c], i) => {
            const p = prog(f, 24 + i * 18, 22);
            return (
              <div key={n} style={{ position: 'absolute', left: x * k, top: 0, height: 70, width: w * k * p, background: `${c}cc`, borderRadius: 8, display: 'flex', alignItems: 'center', paddingLeft: 14, fontSize: P ? 22 : 26, fontWeight: 700, color: C.bg, overflow: 'hidden', whiteSpace: 'nowrap' }}>{p > 0.6 ? `${n} · ${w} ms` : ''}</div>
            );
          })}
          <Rise at={64}><div style={{ position: 'absolute', top: 84, left: 0, fontSize: 22, color: C.muted, fontFamily: MONO }}>0 ms</div></Rise>
          <Rise at={64}><div style={{ position: 'absolute', top: 84, right: 0, fontSize: 22, color: C.muted, fontFamily: MONO, whiteSpace: 'nowrap', textAlign: 'right' }}>190 ms: first content</div></Rise>
        </div>
        <Rise at={80}><div style={{ fontSize: P ? 30 : 36, fontWeight: 700, marginTop: 30, lineHeight: 1.3 }}>Diagnosis: <span style={{ color: C.bad }}>the fallback</span>, not the network or the GPU.</div></Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 26 }}>
          <Chip at={96} color={C.verify} size={P ? 23 : 26}>engine · queue · delivery · fallback</Chip>
          <Chip at={104} color={C.verify} size={P ? 23 : 26}>move KV, or recompute?</Chip>
          <Chip at={112} color={C.muted} size={P ? 23 : 26}>missing evidence = unknown, never a pass</Chip>
        </div>
      </Pad>
      <Source at={30}>Bundled example evidence: aiinfra hybrid diagnose --input path-evidence.json</Source>
    </Scene>
  );
};

// 57.5–64.5 · Inside each site. Figures: the bundled examples of spec-decode, kv-tiers, lora, mig and shift.
export const REngines: React.FC = () => {
  const P = usePortrait();
  const tiles: [string, string, string, string][] = [
    ['spec-decode', '3 → 5 draft tokens', '+10% decode speed at the measured batch', C.plan],
    ['kv-tiers', '82% → 87.5%', 'prompt tokens from cache, with 32 GB of host DRAM', C.verify],
    ['lora', '38% → 3%', 'of the KV cache taken by adapter slots, on 3 of 4 replicas', C.account],
    ['mig', '12 → 4 GPUs', 'embedders, rerankers and guards on MIG', C.neo],
    ['shift', '−17%', 'batch inference cost, moved to cheaper hours and sites', C.good],
  ];
  const cols = P ? 2 : 3, w = P ? 455 : 540;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>Inside each site</Kicker>
        <Title size={P ? 54 : 60}>And the settings engines leave to you.</Title>
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 20, marginTop: 36 }}>
          {tiles.map(([name, v, l, c], i) => (
            <Card key={name} at={18 + i * 10} color={c} style={{ width: w, boxSizing: 'border-box' }}>
              <div style={{ fontFamily: MONO, fontSize: 22, color: c }}>inference {name}</div>
              <div style={{ fontSize: P ? 40 : 46, fontWeight: 800, letterSpacing: -1, marginTop: 8, whiteSpace: 'nowrap' }}>{v}</div>
              <div style={{ fontSize: P ? 21 : 23, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{l}</div>
            </Card>
          ))}
        </div>
      </Pad>
      <Source at={30}>Bundled examples; spec-decode positions past the measured 3 are extrapolated</Source>
    </Scene>
  );
};

// 64.5–72.5 · Checked. Figures: the hybrid lab's run on main (validation/hybrid-lab, LiteLLM 1.112.1).
export const RChecked: React.FC = () => {
  const P = usePortrait();
  const rows: [string, string, string][] = [
    ['spill share', '60.0%', '60.3%'],
    ['residency leak', 'leak', '10/10 reached us-east-1'],
    ['site down', '4.0 req/s', '4.0 req/s'],
    ['cold start', '8.0 s', '8.1 s'],
  ];
  const cw = P ? [270, 210, 400] : [360, 280, 520];
  const cell = (t: string, w: number, color = C.ink2, bold = false) => <div style={{ width: w, fontSize: P ? 25 : 30, color, fontWeight: bold ? 700 : 500 }}>{t}</div>;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Checked, not just modelled</Kicker>
        <Title size={P ? 54 : 60}>Every plan runs against a real LiteLLM gateway in CI.</Title>
        <Rise at={16}>
          <div style={{ marginTop: 34, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 16, padding: '16px 26px', display: 'inline-block' }}>
            <div style={{ display: 'flex', paddingBottom: 10, borderBottom: `1px solid ${C.line}` }}>{cell('', cw[0])}{cell('predicted', cw[1], C.muted)}{cell('measured', cw[2], C.muted)}</div>
            {rows.map(([k, a, b], i) => (
              <Rise key={k} at={28 + i * 9} dy={8}>
                <div style={{ display: 'flex', alignItems: 'center', padding: '10px 0' }}>{cell(k, cw[0], C.ink, true)}{cell(a, cw[1])}{cell(b + '  ✓', cw[2], C.good, true)}</div>
              </Rise>
            ))}
          </div>
        </Rise>
        <Rise at={80}>
          <div style={{ marginTop: 30, padding: '18px 24px', borderLeft: `6px solid ${C.bad}`, background: `${C.bad}12`, borderRadius: 10, fontSize: P ? 27 : 31, lineHeight: 1.35, maxWidth: P ? 940 : 1500 }}>
            <b>It caught a bug before release:</b> under LiteLLM's default routing, rpm limits never spilled. <span style={{ color: C.good, fontWeight: 700 }}>Fixed, then measured.</span>
          </div>
        </Rise>
      </Pad>
      <Source at={30}>validation/hybrid-lab: stand-in sites, a real LiteLLM proxy, a killed site as the outage</Source>
    </Scene>
  );
};

// 72.5–79 · Call to action: one install, every command over MCP, read-only.
export const RCTA: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 64 : 76, fontWeight: 800, letterSpacing: -1.5, lineHeight: 1.1 }}>Plan across the whole fleet.</div></Rise>
        <div style={{ marginTop: 34 }}>
          <Terminal at={14} width={P ? 940 : 1380} fontSize={P ? 24 : 30} cps={44} lines={[
            { cmd: 'npx aiinfra-tools@0.6.0 inference --help' },
            { out: 'spec-decode kv-tiers spill residency lora', color: C.plan },
            { out: 'coldstart mig shift survive drift', color: C.plan },
          ]} />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 30 }}>
          <Chip at={70} color={C.verify} size={P ? 24 : 27}>every command over MCP</Chip>
          <Chip at={78} color={C.good} size={P ? 24 : 27}>read-only: it plans, a person approves</Chip>
          <Chip at={86} color={C.account} size={P ? 24 : 27}>open source · Apache-2.0</Chip>
        </div>
        <Rise at={100}><div style={{ marginTop: 34, fontFamily: MONO, fontSize: P ? 28 : 34, color: C.ink2 }}>github.com/hardikashah-eng/AIInfraTools</div></Rise>
      </Pad>
    </Scene>
  );
};
