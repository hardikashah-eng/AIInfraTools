// The 45-second storyboard, one scene per beat:
//   00–04 Hook · 04–10 Introduce · 10–18 Plan · 18–26 Verify · 26–34 Optimize · 34–40 Agent-native · 40–45 Call to action
// Every figure on screen comes from running the tools in this repository (v0.4.0) or from TraceLab; the comment above
// each scene says which, and a small line on screen marks demo data and schematics. Screenshots are the tools' own
// pages (scripts/screenshots.py). Each scene lays out for landscape (1920×1080) or portrait (1080×1350, LinkedIn).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { Browser, Chip, Count, Kicker, prog, Rise, Scene, Source, Stat, Terminal, Title, usePortrait } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => {
  const P = usePortrait();
  return <AbsoluteFill style={{ padding: P ? '90px 70px 120px' : '96px 120px 120px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>;
};

/** A schematic agent session: each turn re-sends the previous context (read from cache) plus what the last turn added. */
const AgentSession: React.FC<{ width: number; turns?: number }> = ({ width, turns = 7 }) => {
  const f = useCurrentFrame();
  const rowH = 28, gap = 11;
  const ctxAt = (k: number) => 0.2 + (0.8 * k) / (turns - 1);
  return (
    <div style={{ width }}>
      {Array.from({ length: turns }, (_, i) => {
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
      <div style={{ display: 'flex', gap: 26, marginTop: 12, marginLeft: 108, fontSize: 20, color: C.ink2 }}>
        <span><span style={{ display: 'inline-block', width: 16, height: 16, borderRadius: 4, background: `${C.plan}55`, marginRight: 8, verticalAlign: -2 }} />context re-read from cache</span>
        <span><span style={{ display: 'inline-block', width: 16, height: 16, borderRadius: 4, background: C.account, marginRight: 8, verticalAlign: -2 }} />new tokens</span>
      </div>
    </div>
  );
};

// 00–04 · The hook. Drawn in full on frame 0, the thumbnail feeds show before playback.
export const Hook: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene fadeIn={false}>
      <Pad>
        <Kicker color={C.account} at={0}>Agentic traffic</Kicker>
        <Title at={0} size={P ? 76 : 92}>Your AI agents aren't chat traffic.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 40 : 80, marginTop: P ? 44 : 56, alignItems: P ? 'stretch' : 'center' }}>
          <AgentSession width={P ? 940 : 820} />
          <Rise at={0} style={{ width: P ? 940 : 760 }}>
            <div style={{ fontSize: P ? 50 : 56, fontWeight: 700, lineHeight: 1.18, color: C.plan, letterSpacing: -1 }}>
              Why are we sizing GPU fleets as if they were?
            </div>
          </Rise>
        </div>
      </Pad>
      <Source at={0}>Schematic: each turn re-sends its growing context, most of it read back from the prompt cache</Source>
    </Scene>
  );
};

// 04–10 · Introduce AIInfraTools: one toolkit joining agent workloads, GPU infrastructure and economics.
export const Intro: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const nodes: { name: string; items: string; color: string }[] = [
    { name: 'Agent workloads', items: 'sessions · cache · tool calls', color: C.account },
    { name: 'GPU infrastructure', items: 'GPUs · fleets · hybrid clouds', color: C.plan },
    { name: 'Economics', items: '$/token · GPU-hours · $/task', color: C.good },
  ];
  const dash = (f * 3) % 40;
  const W = P ? 940 : 1680, nodeW = P ? 940 : 470, rowGap = P ? 26 : 0;
  return (
    <Scene>
      <Pad>
        <Rise at={4}>
          <div style={{ fontSize: P ? 96 : 120, fontWeight: 800, letterSpacing: -4 }}>
            AIInfra<span style={{ color: C.plan }}>Tools</span>
          </div>
        </Rise>
        <Rise at={16}>
          <div style={{ fontSize: P ? 44 : 50, fontWeight: 600, lineHeight: 1.25, color: C.ink, marginTop: 14, maxWidth: W }}>
            One open-source toolkit connecting <span style={{ color: C.account }}>agent workloads</span>, <span style={{ color: C.plan }}>GPU infrastructure</span> and <span style={{ color: C.good }}>economics</span>.
          </div>
        </Rise>
        <div style={{ position: 'relative', marginTop: P ? 50 : 70, width: W, display: 'flex', flexDirection: P ? 'column' : 'row', justifyContent: 'space-between', gap: rowGap }}>
          {!P && (
            <svg width={W} height={160} style={{ position: 'absolute', left: 0, top: 0 }}>
              {[0, 1].map(i => (
                <line key={i} x1={nodeW * (i + 1) + 105 * i} y1={80} x2={nodeW * (i + 1) + 105 * (i + 1)} y2={80} stroke={C.ink2} strokeWidth={4} strokeDasharray="12 9" strokeDashoffset={-dash} opacity={prog(f, 50 + i * 10)} />
              ))}
            </svg>
          )}
          {nodes.map((n, i) => (
            <Rise key={n.name} at={30 + i * 10} style={{ width: nodeW }}>
              <div style={{ height: P ? 'auto' : 160, boxSizing: 'border-box', background: C.panel, border: `2px solid ${n.color}`, borderRadius: 20, padding: P ? '22px 28px' : '30px 32px', boxShadow: `0 0 50px ${n.color}22` }}>
                <div style={{ fontSize: P ? 38 : 40, fontWeight: 800, color: n.color }}>{n.name}</div>
                <div style={{ fontFamily: MONO, fontSize: P ? 22 : 23, color: C.ink2, marginTop: 14 }}>{n.items}</div>
              </div>
            </Rise>
          ))}
        </div>
      </Pad>
    </Scene>
  );
};

// 10–18 · Plan. Inference Sizer: `size.mjs --model deepseek-v4-pro --gpu B200`; FleetScope: "Hybrid chat burst".
export const Plan: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const shots = [
    { src: 'sizer.jpg', url: 'hardikashah-eng.github.io/AIInfraTools/sizer', caption: <>Inference Sizer · DeepSeek-V4-Pro on B200: <b style={{ color: C.plan }}><Count to={24} at={40} /> GPUs on 5 nodes</b>, TTFT 110 ms</>, origin: '50% 30%' },
    { src: 'fleetscope.jpg', url: 'hardikashah-eng.github.io/AIInfraTools/fleetscope', caption: <>FleetScope · agent traffic replayed on on-prem + neocloud: <b style={{ color: C.bad }}>KV cache full at 06:02</b></>, origin: '55% 62%' },
  ];
  const head = (
    <>
      <Kicker color={C.plan}>Plan</Kicker>
      <Title size={P ? 52 : 58}>Size inference deployments and replay agent workloads across hybrid GPU fleets.</Title>
    </>
  );
  if (P) {
    // one window, the Sizer then FleetScope
    const second = prog(f, 118, 16);
    return (
      <Scene>
        <Pad>
          {head}
          <div style={{ position: 'relative', marginTop: 40, height: 620 }}>
            {shots.map((s, i) => (
              <div key={s.src} style={{ position: 'absolute', inset: 0, opacity: i === 0 ? 1 - second : second }}>
                <Browser src={s.src} url={s.url} at={i === 0 ? 8 : 118} width={940} zoomFrom={1.3} zoomTo={1.4} origin={i === 0 ? '92% 40%' : s.origin} />
                <div style={{ marginTop: 18, fontSize: 26, color: C.ink2, lineHeight: 1.35 }}>{s.caption}</div>
              </div>
            ))}
          </div>
        </Pad>
      </Scene>
    );
  }
  return (
    <Scene>
      <Pad>
        {head}
        <div style={{ display: 'flex', gap: 40, marginTop: 50 }}>
          {shots.map((s, i) => (
            <div key={s.src} style={{ width: 820 }}>
              <Browser src={s.src} url={s.url} at={14 + i * 24} width={820} zoomFrom={1} zoomTo={1.07} origin={s.origin} />
              <Rise at={40 + i * 24}><div style={{ marginTop: 18, fontSize: 25, color: C.ink2, lineHeight: 1.35 }}>{s.caption}</div></Rise>
            </div>
          ))}
        </div>
      </Pad>
    </Scene>
  );
};

// 18–26 · Verify. `aiinfra report --demo`: predicted TPOT −22.3%, measured +7.8% → roll back, recalibrate.
export const Verify: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const bars: { label: string; pred: number; meas: number }[] = [
    { label: 'TTFT', pred: -13.0, meas: 7.0 },
    { label: 'TPOT', pred: -22.3, meas: 7.8 },
  ];
  const scale = 14;
  const steps = ['5%', '25%', '50%', '100%'];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Verify</Kicker>
        <Title size={P ? 52 : 58}>Compare predicted and measured performance. Detect regressions before rollout.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 40 : 90, marginTop: P ? 44 : 60, alignItems: P ? 'stretch' : 'flex-start' }}>
          <div style={{ width: P ? 940 : 860 }}>
            <Rise at={20}><div style={{ fontSize: 25, color: C.ink2, marginBottom: 24 }}>A new engine version vs the current one, on replayed agent sessions</div></Rise>
            {bars.map((b, i) => {
              const p = prog(f, 34 + i * 10, 26), m = prog(f, 64 + i * 10, 26);
              return (
                <div key={b.label} style={{ display: 'flex', alignItems: 'center', marginBottom: 26, opacity: prog(f, 30 + i * 10) }}>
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
          </div>
          <div style={{ width: P ? 940 : 600 }}>
            <Rise at={100}>
              <div style={{ padding: '22px 28px', borderRadius: 16, background: `${C.bad}18`, border: `2px solid ${C.bad}` }}>
                <div style={{ fontSize: 22, letterSpacing: 2, textTransform: 'uppercase', color: C.bad, fontWeight: 700 }}>Regression caught before rollout</div>
                <div style={{ fontSize: 34, fontWeight: 700, marginTop: 8 }}>Roll back · recalibrate the sizer</div>
              </div>
            </Rise>
            <Rise at={130}>
              <div style={{ fontSize: 23, color: C.ink2, marginTop: 30, marginBottom: 14 }}>Canary steps each wait for <span style={{ fontFamily: MONO, color: C.account }}>approve --by &lt;person&gt;</span></div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {steps.map((s, i) => (
                  <React.Fragment key={s}>
                    <div style={{ fontFamily: MONO, fontSize: 26, fontWeight: 700, color: C.verify, padding: '10px 16px', borderRadius: 12, border: `1px solid ${C.line}`, background: C.panel }}>{s}</div>
                    {i < steps.length - 1 && <div style={{ color: C.muted, fontSize: 24 }}>→</div>}
                  </React.Fragment>
                ))}
              </div>
            </Rise>
          </div>
        </div>
      </Pad>
      <Source at={40}>Figures: aiinfra report --demo</Source>
    </Scene>
  );
};

// 26–34 · Optimize. `aiinfra demo` (a real week of Microsoft's Philly GPU cluster) and `aiinfra report --demo`.
export const Optimize: React.FC = () => {
  const P = usePortrait();
  const w = P ? 940 : 540;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Optimize</Kicker>
        <Title size={P ? 52 : 58}>Identify wasted GPU-hours, expensive retries and cost per resolved task.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 20 : 30, marginTop: P ? 44 : 64 }}>
          <Stat at={24} width={w} color={C.bad} value={<Count to={20} at={24} suffix="%" />} label="of 315,422 GPU-hours went to training attempts that failed or restarted" />
          <Stat at={50} width={w} color={C.account} value={<><Count to={6914} at={50} prefix="$" />/week</>} label="back by capping one namespace's retries: a plan, queued for a person to approve" />
          <Stat at={76} width={w} color={C.good} value={<Count to={0.46} at={76} decimals={2} prefix="$" />} label="per resolved agent task (83% resolved), and when self-hosting pays" />
        </div>
      </Pad>
      <Source at={30}>aiinfra demo: a real week of the 552-machine Philly cluster (2017) · $ per task: aiinfra report --demo</Source>
    </Scene>
  );
};

// 34–40 · Agent-native: seven tools, an MCP server (20 tools), seven Agent Skills (skills/<tool>/SKILL.md), and
// approval guardrails (the MCP server exposes no live, apply or approve action).
export const AgentNative: React.FC = () => {
  const P = usePortrait();
  const tools = ['inference-sizer', 'fleetscope', 'fleetops', 'gpu-health', 'gpu-ledger', 'harness-ledger', 'hybrid-tracing'];
  const tiles: { title: string; line: string; color: string }[] = [
    { title: 'MCP', line: '20 tools for Claude, Cursor or any MCP client', color: C.verify },
    { title: 'Agent Skills', line: 'one per tool: skills/<tool>/SKILL.md', color: C.plan },
    { title: 'Human approval', line: 'live actions wait for approve --by <person>; agents can plan, not apply', color: C.account },
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Agent-native</Kicker>
        <Title size={P ? 54 : 62}>Seven tools. MCP. Agent Skills. Human approval guardrails.</Title>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: P ? 34 : 40, width: P ? 940 : 1680 }}>
          {tools.map((t, i) => <Chip key={t} at={18 + i * 5} color={C.ink2} size={P ? 22 : 24}>{t}</Chip>)}
        </div>
        <div style={{ marginTop: P ? 30 : 36 }}>
          <Terminal at={46} width={P ? 940 : 1180} fontSize={P ? 25 : 30} lines={[{ cmd: 'claude mcp add aiinfra -- npx -y aiinfra-tools mcp' }]} />
        </div>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 14 : 24, marginTop: P ? 24 : 30 }}>
          {tiles.map((t, i) => (
            <Rise key={t.title} at={90 + i * 10} style={{ width: P ? 940 : 544 }}>
              <div style={{ background: C.panel, border: `2px solid ${t.color}`, borderRadius: 16, padding: P ? '16px 22px' : '20px 24px' }}>
                <div style={{ fontSize: P ? 28 : 30, fontWeight: 800, color: t.color }}>{t.title}</div>
                <div style={{ fontSize: P ? 21 : 22, color: C.ink2, marginTop: 6, lineHeight: 1.35 }}>{t.line}</div>
              </div>
            </Rise>
          ))}
        </div>
      </Pad>
    </Scene>
  );
};

// 40–45 · Call to action.
export const CTA: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const lines: [string, string][] = [
    ['Open source.', C.ink],
    ['Try the demo.', C.plan],
    ['Explore the GitHub repository.', C.ink],
  ];
  const glow = interpolate(f, [60, 90], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <Scene fade={14}>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: P ? '0 60px' : 0 }}>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 6 : 26, justifyContent: 'center' }}>
          {lines.map(([l, c], i) => (
            <Rise key={l} at={4 + i * 12}><div style={{ fontSize: P ? 64 : 62, fontWeight: 800, letterSpacing: -1.5, color: c }}>{l}</div></Rise>
          ))}
        </div>
        <div style={{ marginTop: 50, textAlign: 'left' }}>
          <Terminal at={30} width={P ? 820 : 900} fontSize={P ? 40 : 44} lines={[{ cmd: 'npx aiinfra-tools demo' }]} />
        </div>
        <Rise at={56}>
          <div style={{ fontSize: P ? 34 : 44, fontWeight: 700, marginTop: 44, fontFamily: MONO, lineHeight: 1.35, textShadow: `0 0 ${24 * glow}px ${C.plan}88` }}>
            github.com/{P ? <br /> : null}<span style={{ color: C.plan }}>hardikashah-eng/AIInfraTools</span>
          </div>
        </Rise>
        <Rise at={70}><div style={{ fontSize: 26, color: C.muted, marginTop: 20 }}>Apache-2.0 · v0.4.0 · AIInfraTools</div></Rise>
      </AbsoluteFill>
    </Scene>
  );
};
