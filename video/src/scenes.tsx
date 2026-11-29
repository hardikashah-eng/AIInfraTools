// The scenes, in order. Every figure on screen comes from running the tools on this repository (v0.4.0); the
// comment above each scene says which command. Screenshots are the tools' own pages (scripts/screenshots.py).
// Each scene lays out for landscape (1920×1080) or portrait (1080×1350, LinkedIn): see usePortrait().
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { Browser, Chip, Count, Kicker, prog, Rise, Scene, Source, Stat, Terminal, Title, usePortrait } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => {
  const P = usePortrait();
  return <AbsoluteFill style={{ padding: P ? '90px 70px 120px' : '100px 120px 130px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>;
};
/** Side by side in landscape, stacked in portrait. */
const Split: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const P = usePortrait();
  return <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 36 : 60, alignItems: P ? 'stretch' : 'center' }}>{children}</div>;
};

// 0. What's different, on screen from the first frame (the thumbnail feeds show): seven jobs that usually take seven
// products, in one toolkit. Each tile names the part of the repository that does it.
const UNIQUE: { title: string; line: string; tool: string; color: string }[] = [
  { title: 'Agentic optimization', line: 'agent sessions, prompt-cache reuse, cost per resolved task', tool: 'harness-ledger · agentic', color: C.account },
  { title: 'GPU optimization', line: 'right-size, find idle and lost GPU-hours, plan savings', tool: 'sizer · gpu-health · gpu-ledger', color: C.plan },
  { title: 'Live twin', line: 'forecasts traffic and names the next breach before it happens', tool: 'fleetscope live-twin', color: C.plan },
  { title: 'Hybrid cloud', line: 'on-prem, neocloud and any cloud, one hub', tool: 'fleetscope · deploy', color: C.neo },
  { title: 'Unified tracing', line: 'one timeline across sites, clocks aligned', tool: 'hybrid-tracing', color: C.verify },
  { title: 'Safe infra changes', line: 'replay real traffic on before and after; canaries wait for a person', tool: 'fleetops shadow · canary', color: C.verify },
  { title: 'Outage drills', line: 'simulate a pool, a site or a link going down', tool: 'fleetscope stress · game days', color: C.bad },
  { title: 'All in one loop', line: 'plan → verify → account, every fix measured', tool: 'npx aiinfra-tools', color: C.good },
];
export const Unique: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const cols = P ? 2 : 4, gap = P ? 16 : 22, width = P ? 940 : 1680;
  const tileW = (width - gap * (cols - 1)) / cols;
  return (
    <Scene fadeIn={false}>
      <Pad>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 22 }}>
          <div style={{ fontSize: P ? 44 : 46, fontWeight: 800, letterSpacing: -1 }}>AIInfra<span style={{ color: C.plan }}>Tools</span></div>
          <div style={{ fontSize: P ? 22 : 24, color: C.muted, fontFamily: MONO }}>open source · v0.4.0</div>
        </div>
        <div style={{ fontSize: P ? 54 : 64, fontWeight: 700, lineHeight: 1.12, letterSpacing: -1.5, marginTop: P ? 16 : 18, maxWidth: width }}>
          Agent and GPU optimization, a live twin, hybrid cloud and tracing. <span style={{ color: C.plan, whiteSpace: 'nowrap' }}>One toolkit.</span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap, marginTop: P ? 36 : 48, width }}>
          {UNIQUE.map((u, i) => {
            // each tile lights up in turn after the first second; all are drawn from frame 0
            const lit = interpolate(f - 30 - i * 9, [0, 8, 26], [0, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            const last = i === UNIQUE.length - 1;
            return (
              <div key={u.title} style={{ width: tileW, boxSizing: 'border-box', background: last ? `${C.good}14` : C.panel, border: `${last ? 2 : 1}px solid ${last ? C.good : C.line}`, borderRadius: 16, padding: P ? '18px 20px' : '22px 24px', boxShadow: `0 0 ${30 * lit}px ${u.color}66`, transform: `translateY(${-4 * lit}px)` }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{ width: 12, height: 12, borderRadius: 3, background: u.color }} />
                  <div style={{ fontSize: P ? 27 : 29, fontWeight: 700 }}>{u.title}</div>
                </div>
                <div style={{ fontSize: P ? 20 : 21, color: C.ink2, lineHeight: 1.35, marginTop: 10, minHeight: P ? 54 : 57 }}>{u.line}</div>
                <div style={{ fontFamily: MONO, fontSize: P ? 16 : 17, color: u.color, marginTop: 10, opacity: 0.9 }}>{u.tool}</div>
              </div>
            );
          })}
        </div>
      </Pad>
    </Scene>
  );
};

// 1. Agent traffic, on screen from the first frame (the thumbnail). 96%: harness-ledger on TraceLab, 8,058 real
// coding-agent sessions (harness-ledger/docs/VALIDATION-TRACELAB.md). The session drawing is a schematic.
const AgentSession: React.FC<{ width: number }> = ({ width }) => {
  const f = useCurrentFrame();
  const turns = 8, rowH = 30, gap = 12;
  return (
    <div style={{ width }}>
      {Array.from({ length: turns }, (_, i) => {
        // each turn re-sends the previous context (cached) plus what the last turn added (tool results, output)
        const ctxAt = (k: number) => 0.2 + (0.8 * k) / (turns - 1);
        const ctx = ctxAt(i), fresh = i === 0 ? ctx : ctx - ctxAt(i - 1);
        const glow = 0.8 + 0.2 * Math.sin((f / 30) * Math.PI * 1.2 - i * 0.6);
        return (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: gap }}>
            <div style={{ width: 92, fontFamily: MONO, fontSize: 20, color: C.muted, textAlign: 'right' }}>turn {i + 1}</div>
            <div style={{ display: 'flex', height: rowH, width: (width - 108) * ctx, borderRadius: 7, overflow: 'hidden' }}>
              {i > 0 && <div style={{ flex: 1, background: `${C.plan}55`, borderRight: `2px solid ${C.bg}` }} />}
              <div style={{ width: `${(fresh * 100) / ctx}%`, background: C.account, opacity: glow }} />
            </div>
          </div>
        );
      })}
      <div style={{ display: 'flex', gap: 26, marginTop: 14, marginLeft: 108, fontSize: 20, color: C.ink2 }}>
        <span><span style={{ display: 'inline-block', width: 16, height: 16, borderRadius: 4, background: `${C.plan}55`, marginRight: 8, verticalAlign: -2 }} />context re-read from cache</span>
        <span><span style={{ display: 'inline-block', width: 16, height: 16, borderRadius: 4, background: C.account, marginRight: 8, verticalAlign: -2 }} />new tokens</span>
      </div>
    </div>
  );
};
export const Hook: React.FC = () => {
  const P = usePortrait();
  const stat = (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, marginTop: P ? 28 : 36 }}>
      <div style={{ fontSize: P ? 92 : 104, fontWeight: 800, color: C.plan, letterSpacing: -3, lineHeight: 1 }}>96%</div>
      <div style={{ fontSize: P ? 26 : 28, color: C.ink2, lineHeight: 1.3 }}>of coding agents' input is<br />re-read from the prompt cache</div>
    </div>
  );
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account} at={0}>Agentic traffic</Kicker>
        <Title at={0} size={P ? 72 : 84}>Your AI agents aren't chat traffic.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 30 : 90, marginTop: P ? 40 : 54, alignItems: P ? 'stretch' : 'flex-start' }}>
          <div style={{ width: P ? 940 : 760 }}>
            <AgentSession width={P ? 940 : 760} />
          </div>
          <div style={{ width: P ? 940 : 820 }}>
            {stat}
            <Rise at={45}>
              <div style={{ fontSize: P ? 34 : 38, fontWeight: 700, lineHeight: 1.3, marginTop: P ? 30 : 44 }}>
                Swap a GPU, engine or router: will your agents slow down, or finish fewer tasks?
              </div>
            </Rise>
            <Rise at={95}>
              <div style={{ fontSize: P ? 32 : 36, fontWeight: 700, color: C.plan, marginTop: 22 }}>Test it on their real traffic before it ships.</div>
            </Rise>
          </div>
        </div>
      </Pad>
      <Source at={0}>96%: TraceLab, 8,058 real coding-agent sessions (CC BY 4.0) · session drawing is a schematic</Source>
    </Scene>
  );
};

// 2. The name and the promise.
export const TitleCard: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const w = interpolate(f, [16, 50], [0, P ? 640 : 760], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <Scene>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: P ? '0 60px' : 0 }}>
        <Rise at={4} dy={30}>
          <div style={{ fontSize: P ? 128 : 150, fontWeight: 800, letterSpacing: P ? -4 : -5 }}>
            AIInfra<span style={{ color: C.plan }}>Tools</span>
          </div>
        </Rise>
        <div style={{ height: 4, width: w, margin: '18px auto 30px', background: `linear-gradient(90deg, ${C.plan}, ${C.verify}, ${C.account})`, borderRadius: 2 }} />
        <Rise at={24}>
          <div style={{ fontSize: P ? 44 : 46, color: C.ink2, fontWeight: 500, lineHeight: 1.35 }}>
            <span style={{ color: C.plan }}>Plan</span> → <span style={{ color: C.verify }}>verify</span> → <span style={{ color: C.account }}>account</span>
            {P ? <br /> : ' '}for GPU fleets serving AI agents
          </div>
        </Rise>
        <Rise at={40}>
          <div style={{ fontSize: 28, color: C.muted, marginTop: 30, fontFamily: MONO }}>open source · Apache-2.0 · v0.4.0</div>
        </Rise>
      </AbsoluteFill>
    </Scene>
  );
};

// 3. The loop, and which tool does what.
const STAGES = [
  { name: 'Plan', color: C.plan, tools: ['Inference Sizer', 'FleetScope', 'live-twin'] },
  { name: 'Verify', color: C.verify, tools: ['fleetops shadow', 'gpu-health', 'hybrid-tracing'] },
  { name: 'Account', color: C.account, tools: ['gpu-ledger', 'harness-ledger', 'aiinfra report'] },
];
export const Loop: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const dash = (f * 3) % 40;
  if (P) {
    // stacked: Plan ↓ Verify ↓ Account, and back up to Plan on the right
    const boxH = 170, gap = 64, x = 40, w = 760, h = 3 * boxH + 2 * gap + 20;
    return (
      <Scene>
        <Pad>
          <Kicker color={C.ink2}>One loop, seven tools</Kicker>
          <Title size={58}>Measured results feed the next plan</Title>
          <div style={{ position: 'relative', marginTop: 60, height: h }}>
            <svg width={940} height={h} style={{ position: 'absolute', left: 0, top: 0 }}>
              {[0, 1].map(i => (
                <line key={i} x1={x + 120} y1={(i + 1) * boxH + i * gap} x2={x + 120} y2={(i + 1) * (boxH + gap)} stroke={C.line} strokeWidth={4} strokeDasharray="12 9" strokeDashoffset={-dash} opacity={prog(f, 40 + i * 14)} />
              ))}
              <path d={`M ${x + w} ${2 * (boxH + gap) + boxH / 2} C ${x + w + 120} ${2 * (boxH + gap) + boxH / 2}, ${x + w + 120} ${boxH / 2}, ${x + w} ${boxH / 2}`} fill="none" stroke={C.account} strokeOpacity={0.6} strokeWidth={4} strokeDasharray="12 9" strokeDashoffset={dash} opacity={prog(f, 80)} />
            </svg>
            {STAGES.map((s, i) => (
              <Rise key={s.name} at={14 + i * 14} style={{ position: 'absolute', left: x, top: i * (boxH + gap), width: w }}>
                <div style={{ height: boxH, boxSizing: 'border-box', background: C.panel, border: `2px solid ${s.color}`, borderRadius: 22, padding: '24px 32px', boxShadow: `0 0 60px ${s.color}22` }}>
                  <div style={{ fontSize: 48, fontWeight: 800, color: s.color }}>{s.name}</div>
                  <Rise at={30 + i * 14} dy={10}>
                    <div style={{ fontFamily: MONO, fontSize: 25, color: C.ink2, marginTop: 14 }}>{s.tools.join(' · ')}</div>
                  </Rise>
                </div>
              </Rise>
            ))}
          </div>
          <Rise at={90}>
            <div style={{ fontSize: 28, color: C.account, marginTop: 30, textAlign: 'center' }}>measured efficiencies recalibrate the sizer</div>
          </Rise>
        </Pad>
      </Scene>
    );
  }
  return (
    <Scene>
      <Pad>
        <Kicker color={C.ink2}>One loop, seven tools</Kicker>
        <Title>Measured results feed the next plan</Title>
        <div style={{ position: 'relative', marginTop: 80, height: 500 }}>
          <svg width={1680} height={520} style={{ position: 'absolute', left: 0, top: 0 }}>
            {[0, 1].map(i => (
              <line key={i} x1={80 + i * 560 + 400} y1={130} x2={80 + (i + 1) * 560} y2={130} stroke={C.line} strokeWidth={4} strokeDasharray="14 10" strokeDashoffset={-dash} opacity={prog(f, 40 + i * 14)} />
            ))}
            <path d="M 1400 262 C 1400 470, 280 470, 280 262" fill="none" stroke={C.account} strokeOpacity={0.6} strokeWidth={4} strokeDasharray="14 10" strokeDashoffset={-dash} opacity={prog(f, 80)} />
          </svg>
          {STAGES.map((s, i) => (
            <Rise key={s.name} at={14 + i * 14} style={{ position: 'absolute', left: 80 + i * 560, top: 0, width: 400 }}>
              <div style={{ background: C.panel, border: `2px solid ${s.color}`, borderRadius: 22, padding: '28px 34px', boxShadow: `0 0 60px ${s.color}22` }}>
                <div style={{ fontSize: 52, fontWeight: 800, color: s.color }}>{s.name}</div>
                {s.tools.map((t, j) => (
                  <Rise key={t} at={30 + i * 14 + j * 6} dy={10}>
                    <div style={{ fontFamily: MONO, fontSize: 26, color: C.ink2, marginTop: 14 }}>{t}</div>
                  </Rise>
                ))}
              </div>
            </Rise>
          ))}
          <Rise at={90} style={{ position: 'absolute', left: 0, right: 0, top: 440, textAlign: 'center' }}>
            <div style={{ fontSize: 28, color: C.account }}>measured efficiencies recalibrate the sizer</div>
          </Rise>
        </div>
      </Pad>
    </Scene>
  );
};

// 4. Plan: the Inference Sizer. `size.mjs --model deepseek-v4-pro --gpu B200` and `--model kimi-k3 --gpu VR200-NVL72`.
export const Sizer: React.FC = () => {
  const P = usePortrait();
  const stats = (
    <div style={{ display: 'flex', flexDirection: P ? 'row' : 'column', gap: 18, marginTop: P ? 0 : 40 }}>
      <Stat at={40} width={P ? 461 : 520} color={C.plan} value={P ? <><Count to={24} at={40} /> GPUs</> : <><Count to={24} at={40} /> GPUs · <Count to={5} at={40} /> nodes</>} label={P ? 'on 5 nodes: DeepSeek-V4-Pro on B200, TTFT 110 ms, TPOT 23 ms' : 'DeepSeek-V4-Pro on B200, disaggregated prefill/decode, TTFT 110 ms, TPOT 23 ms'} />
      <Stat at={70} width={P ? 461 : 520} color={C.plan} value={<><Count to={1} at={70} dur={10} /> rack</>} label="Kimi K3 on Vera Rubin NVL72, TTFT 47 ms" />
    </div>
  );
  return (
    <Scene>
      <Pad>
        <Split>
          <div style={{ width: P ? 940 : 560 }}>
            <Kicker color={C.plan}>Plan · Inference Sizer</Kicker>
            <Title size={P ? 52 : 56}>GPUs, layout and cost for a model at your latency targets</Title>
            {!P && stats}
          </div>
          <div style={{ marginTop: P ? 0 : 10 }}>
            <Browser src="sizer.jpg" url="hardikashah-eng.github.io/AIInfraTools/sizer" at={10} width={P ? 940 : 1060} zoomFrom={P ? 1.32 : 1} zoomTo={P ? 1.38 : 1.05} origin={P ? '92% 40%' : '70% 20%'} />
            <Rise at={100}>
              <div style={{ marginTop: P ? 18 : 26, fontSize: P ? 22 : 24, color: C.ink2 }}>25 models incl. Kimi K3, DeepSeek V4, GLM-5, Qwen3.5 · 17 accelerators incl. Vera Rubin, MI455X, TPU7x</div>
            </Rise>
          </div>
          {P && stats}
        </Split>
      </Pad>
    </Scene>
  );
};

// 5. Plan: FleetScope, the "Hybrid chat burst" template at 06:02.
export const Fleet: React.FC = () => {
  const P = usePortrait();
  const shot = <Browser src="fleetscope.jpg" url="hardikashah-eng.github.io/AIInfraTools/fleetscope" at={6} width={P ? 940 : 1100} zoomFrom={P ? 1.5 : 1.0} zoomTo={P ? 1.62 : 1.18} origin={P ? '52% 66%' : '62% 62%'} />;
  const chips = (
    <div style={{ display: 'flex', flexDirection: P ? 'row' : 'column', flexWrap: 'wrap', gap: 14, marginTop: P ? 0 : 36, alignItems: 'flex-start' }}>
      <Chip at={70} color={C.bad} size={P ? 24 : 26}>On-prem H100: KV cache full at 06:02</Chip>
      <Chip at={88} color={C.neo} size={P ? 24 : 26}>Neocloud H200: 90 s cold start</Chip>
      <Chip at={106} color={C.ink2} size={P ? 24 : 26}>Outage drill: on-prem pool down</Chip>
    </div>
  );
  const text = (
    <div style={{ width: P ? 940 : 520 }}>
      <Kicker color={C.plan}>Plan · FleetScope</Kicker>
      <Title size={P ? 54 : 56}>Replay real traffic on a hybrid fleet</Title>
      <Rise at={36}>
        <div style={{ fontSize: P ? 28 : 30, color: C.ink2, lineHeight: 1.45, marginTop: P ? 20 : 30 }}>
          On-prem pools, neocloud burst capacity and the link between them, in one graph. Find the bottleneck before your users do.
        </div>
      </Rise>
      {!P && chips}
    </div>
  );
  return (
    <Scene>
      <Pad>
        {P ? (
          <Split>
            {text}
            {shot}
            {chips}
          </Split>
        ) : (
          <Split>
            <div style={{ marginTop: 10 }}>{shot}</div>
            {text}
          </Split>
        )}
      </Pad>
    </Scene>
  );
};

// 6. Verify: a shadow test. `aiinfra report --demo`: predicted TPOT −22.3%, measured +7.8% → roll back, recalibrate.
export const Verify: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const bars: { label: string; pred: number; meas: number }[] = [
    { label: 'TTFT', pred: -13.0, meas: 7.0 },
    { label: 'TPOT', pred: -22.3, meas: 7.8 },
  ];
  const scale = 14; // px per percent
  const steps = ['5%', '25%', '50%', '100%'];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Verify · fleetops shadow</Kicker>
        <Title size={P ? 54 : 60}>Replay your agents' sessions on before and after</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 44 : 80, marginTop: P ? 50 : 70 }}>
          <div style={{ width: P ? 940 : 860 }}>
            <Rise at={20}><div style={{ fontSize: 26, color: C.ink2, marginBottom: 26 }}>Same moments, same growing prefixes, so the cache is tested too</div></Rise>
            {bars.map((b, i) => {
              const p = prog(f, 34 + i * 10, 26);
              const m = prog(f, 64 + i * 10, 26);
              return (
                <div key={b.label} style={{ display: 'flex', alignItems: 'center', marginBottom: P ? 24 : 34, opacity: prog(f, 30 + i * 10) }}>
                  <div style={{ width: 110, fontSize: 30, fontWeight: 700, fontFamily: MONO }}>{b.label}</div>
                  <div style={{ position: 'relative', width: 700, height: 90 }}>
                    <div style={{ position: 'absolute', left: 350, top: -6, bottom: -6, width: 2, background: C.muted }} />
                    <div style={{ position: 'absolute', top: 6, height: 34, right: 350, width: -b.pred * scale * p, background: `${C.verify}55`, border: `2px dashed ${C.verify}`, borderRadius: 6 }} />
                    <div style={{ position: 'absolute', top: 6, left: 362, fontSize: 22, color: C.verify, opacity: p, whiteSpace: 'nowrap', lineHeight: '34px' }}>predicted {b.pred.toFixed(1).replace('-', '−')}%</div>
                    <div style={{ position: 'absolute', top: 50, height: 34, left: 352, width: b.meas * scale * m, background: C.bad, borderRadius: 6 }} />
                    <div style={{ position: 'absolute', top: 50, left: 362 + b.meas * scale * m, fontSize: 22, color: C.bad, opacity: m, whiteSpace: 'nowrap', lineHeight: '34px' }}>measured +{b.meas.toFixed(1)}%</div>
                  </div>
                </div>
              );
            })}
            <Rise at={110}>
              <div style={{ display: 'inline-flex', gap: 18, alignItems: 'center', padding: '18px 28px', borderRadius: 14, background: `${C.bad}18`, border: `2px solid ${C.bad}`, fontSize: 32, fontWeight: 700, color: C.bad }}>
                Verdict: roll back · recalibrate the sizer
              </div>
            </Rise>
          </div>
          <div style={{ width: P ? 940 : 640 }}>
            <Rise at={40}><div style={{ fontSize: 26, color: C.ink2, marginBottom: P ? 18 : 26 }}>Canary steps on llm-d and Argo Rollouts</div></Rise>
            <div style={{ display: 'flex', flexDirection: 'column', gap: P ? 12 : 16 }}>
              {steps.map((s, i) => (
                <Rise key={s} at={56 + i * 12} dy={12}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 20, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 14, padding: P ? '11px 22px' : '14px 22px' }}>
                    <div style={{ fontFamily: MONO, fontSize: 30, fontWeight: 700, color: C.verify, width: 100 }}>{s}</div>
                    <div style={{ fontFamily: MONO, fontSize: 22, color: i === 0 ? C.ink2 : C.account }}>{i === 0 ? 'start' : 'waits for: approve --by <person>'}</div>
                  </div>
                </Rise>
              ))}
            </div>
            <Rise at={120}><div style={{ fontSize: 26, color: C.ink, marginTop: P ? 20 : 26, fontWeight: 600 }}>The tools never approve on their own.</div></Rise>
          </div>
        </div>
      </Pad>
      <Source at={40}>Figures: aiinfra report --demo</Source>
    </Scene>
  );
};

// 7. Diagnose: `aiinfra demo` on a real week of Microsoft's Philly GPU cluster trace.
export const Diagnose: React.FC = () => {
  const P = usePortrait();
  const w = P ? 461 : 400;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Verify · fleetops + gpu-health</Kicker>
        <Title size={P ? 54 : 60}>A real week of a 552-machine GPU cluster</Title>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: P ? 18 : 28, marginTop: P ? 50 : 70, width: P ? 940 : undefined }}>
          <Stat at={24} width={w} value={<Count to={315422} at={24} dur={40} />} label="GPU-hours of training attempts" />
          <Stat at={44} width={w} color={C.bad} value={<Count to={20} at={44} suffix="%" />} label="of them in attempts that failed or restarted" />
          <Stat at={64} width={w} color={C.verify} value={<Count to={9} at={64} dur={16} />} label="incidents found; 6 were one namespace's jobs, not the hardware" />
          <Stat at={84} width={w} color={C.good} value={<Count to={6914} at={84} prefix="$" />} label="a week back from a plan: cap one namespace's retries" />
        </div>
        <Rise at={120}>
          <div style={{ marginTop: P ? 44 : 60, fontSize: P ? 24 : 30, fontFamily: MONO, color: C.account, lineHeight: 1.5 }}>
            observe → diagnose → simulate →{P ? <br /> : ' '}approve → optimize → verify
          </div>
        </Rise>
      </Pad>
      <Source at={30}>aiinfra demo · Philly cluster trace, 2017-11-08 → 11-15</Source>
    </Scene>
  );
};

// 8. Account: gpu-ledger (demo org) and harness-ledger (aiinfra report --demo).
export const Account: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const split: [string, number, string][] = [
    ['useful', 84, C.good],
    ['idle', 15, C.account],
    ['lost', 1, C.bad],
  ];
  const p = prog(f, 30, 40);
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Account · gpu-ledger · harness-ledger</Kicker>
        <Title size={P ? 54 : 60}>Every GPU-hour, by team: useful, idle or lost</Title>
        <div style={{ marginTop: P ? 50 : 70, width: P ? 940 : 1680 }}>
          <div style={{ display: 'flex', height: 86, borderRadius: 14, overflow: 'hidden', gap: 4 }}>
            {split.map(([k, v, c]) => (
              <div key={k} style={{ width: `${v * p}%`, minWidth: v * p > 0 ? 18 : 0, background: c, display: 'flex', alignItems: 'center', paddingLeft: 22, fontSize: 30, fontWeight: 700, color: '#0b1120', whiteSpace: 'nowrap', overflow: 'hidden' }}>
                {v >= 10 ? `${k} ${v}%` : ''}
              </div>
            ))}
          </div>
          <Rise at={60}><div style={{ fontSize: 24, color: C.muted, marginTop: 14 }}>18,781 GPU-hours, $25,462 in a week · lost 1%</div></Rise>
        </div>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 18 : 28, marginTop: P ? 40 : 56 }}>
          <Stat at={80} width={P ? 940 : 820} color={C.account} value={<Count to={24192} at={80} prefix="$" suffix="/mo" />} label="neocloud H100 commitment only half used: the biggest saving it found" />
          <Stat at={104} width={P ? 940 : 820} color={C.account} value={<><Count to={0.46} at={104} decimals={2} prefix="$" /> per resolved task</>} label="agent harness at the API (83% resolved), and when self-hosting pays" />
        </div>
      </Pad>
      <Source at={40}>gpu-ledger demo (an org with planted waste) · aiinfra report --demo</Source>
    </Scene>
  );
};

// 9. Deploy anywhere: v0.4.0's up.sh, and hybrid hub + sites.
export const Deploy: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const targets: [string, string][] = [
    ['Google Cloud', C.verify],
    ['AWS', C.account],
    ['Azure', C.verify],
    ['Neoclouds', C.neo],
    ['On-prem', C.plan],
    ['One GPU server', C.ink2],
  ];
  const sites = [
    { name: 'onprem-sd', x: 140, y: 120, c: C.plan },
    { name: 'coreweave-east', x: 140, y: 270, c: C.neo },
    { name: 'lab-1 (vm)', x: 140, y: 420, c: C.ink2 },
  ];
  const hub = { x: 560, y: 270 };
  const diagram = (
    <div style={{ position: 'relative', width: 680, height: 560, opacity: prog(f, 60), transform: P ? 'scale(0.8)' : undefined, transformOrigin: 'top left', marginLeft: P ? 170 : 0, marginBottom: P ? -150 : 0 }}>
      <svg width={680} height={560} style={{ position: 'absolute' }}>
        {sites.map((s, i) => {
          const t = ((f - 70 - i * 9) / 36) % 1;
          const on = f > 70 + i * 9;
          const x = s.x + 170 + (hub.x - s.x - 170) * (t < 0 ? 0 : t);
          const y = s.y + (hub.y - s.y) * (t < 0 ? 0 : t);
          return (
            <g key={s.name}>
              <line x1={s.x + 170} y1={s.y} x2={hub.x} y2={hub.y} stroke={C.line} strokeWidth={3} />
              {on && <circle cx={x} cy={y} r={9} fill={s.c} />}
            </g>
          );
        })}
      </svg>
      {sites.map(s => (
        <div key={s.name} style={{ position: 'absolute', left: s.x - 120, top: s.y - 32, width: 290, padding: '14px 18px', background: C.panel, border: `2px solid ${s.c}`, borderRadius: 14, fontFamily: MONO, fontSize: 22, color: s.c, textAlign: 'center' }}>{s.name}</div>
      ))}
      <div style={{ position: 'absolute', left: hub.x - 30, top: hub.y - 70, width: 170, padding: '20px 0', background: C.panel, border: `2px solid ${C.verify}`, borderRadius: 18, textAlign: 'center', boxShadow: `0 0 50px ${C.verify}33` }}>
        <div style={{ fontSize: 34, fontWeight: 800, color: C.verify }}>hub</div>
        <div style={{ fontSize: 18, color: C.ink2, marginTop: 4 }}>fleetops</div>
      </div>
      {!P && (
        <Rise at={130} style={{ position: 'absolute', left: -40, top: 500, width: 760, textAlign: 'center' }}>
          <div style={{ fontSize: 22, color: C.ink2 }}>sites send GPU metrics out over HTTPS; nothing connects in</div>
        </Rise>
      )}
    </div>
  );
  const chips = (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: P ? 0 : 30, width: P ? 940 : 960 }}>
      {targets.map(([t, c], i) => <Chip key={t} at={110 + i * 6} color={c} size={24}>{t}</Chip>)}
    </div>
  );
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>New in 0.4.0 · deploy anywhere</Kicker>
        <Title size={P ? 54 : 60}>One command on any cloud, neocloud or rack</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 30 : 60, marginTop: P ? 44 : 56 }}>
          <div>
            <Terminal at={16} width={P ? 940 : 960} fontSize={P ? 23 : 26} lines={[
              { cmd: 'deploy/cloud/up.sh gcp' },
              { out: '==> creating GKE Autopilot cluster aiinfratools', color: C.muted },
              { out: '==> hub gcp-us-central1: fleetops, Grafana, pages', color: C.good },
              { cmd: 'deploy/cloud/up.sh k8s --site onprem-sd --hub $HUB' },
              { out: '==> site onprem-sd: collector only', color: C.good },
            ]} />
            {!P && chips}
          </div>
          {diagram}
          {P && chips}
        </div>
      </Pad>
    </Scene>
  );
};

// 10. For agents: the MCP server.
export const Agents: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad style={{ alignItems: 'center', justifyContent: 'center', textAlign: P ? 'center' : undefined }}>
        <Kicker color={C.verify}>For agents</Kicker>
        <Title size={P ? 56 : 64}>Give Claude, Cursor or any MCP client the whole toolkit</Title>
        <div style={{ marginTop: 60, textAlign: 'left' }}>
          <Terminal at={20} width={P ? 940 : 1400} fontSize={P ? 25 : 34} lines={[{ cmd: 'claude mcp add aiinfra -- npx -y aiinfra-tools mcp' }]} />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 22, marginTop: 50 }}>
          <Chip at={70} color={C.verify} size={30}>20 MCP tools</Chip>
          <Chip at={80} color={C.plan} size={30}>21 JSON Schemas</Chip>
          <Chip at={90} color={C.account} size={30}>live actions stay with people</Chip>
        </div>
      </Pad>
    </Scene>
  );
};

// 11. Try it.
export const Outro: React.FC = () => {
  const P = usePortrait();
  const { durationInFrames } = useVideoConfig();
  return (
    <Scene fade={durationInFrames > 60 ? 14 : 8}>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: P ? '0 60px' : 0 }}>
        <Rise at={6}><div style={{ fontSize: P ? 48 : 50, color: C.ink2, fontWeight: 500, lineHeight: 1.3 }}>Try the whole loop on a{P ? <br /> : ' '}real cluster week</div></Rise>
        <div style={{ marginTop: 40, textAlign: 'left' }}>
          <Terminal at={18} width={P ? 820 : 1000} fontSize={P ? 40 : 44} lines={[{ cmd: 'npx aiinfra-tools demo' }]} />
        </div>
        <Rise at={56}>
          <div style={{ fontSize: P ? 32 : 40, fontWeight: 700, marginTop: 56, fontFamily: MONO, lineHeight: 1.4 }}>
            github.com/{P ? <br /> : null}<span style={{ color: C.plan }}>hardikashah-eng/AIInfraTools</span>
          </div>
        </Rise>
        <Rise at={72}><div style={{ fontSize: 26, color: C.muted, marginTop: 22 }}>Inference Sizer and FleetScope run in your browser · Apache-2.0</div></Rise>
      </AbsoluteFill>
    </Scene>
  );
};
