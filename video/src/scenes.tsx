// The scenes, in order. Every figure on screen comes from running the tools on this repository (v0.4.0); the
// comment above each scene says which command. Screenshots are the tools' own pages (scripts/screenshots.py).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { Browser, Chip, Count, Kicker, prog, Rise, Scene, Source, Stat, Terminal, Title } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <AbsoluteFill style={{ padding: '100px 120px 130px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>
);

// 1. The three questions every AI infrastructure team gets asked.
export const Hook: React.FC = () => {
  const qs: [string, string][] = [
    ['How many GPUs does this model need?', C.plan],
    ['Did the upgrade actually help?', C.verify],
    ['What is it costing us?', C.account],
  ];
  return (
    <Scene>
      <Pad style={{ justifyContent: 'center', gap: 34 }}>
        {qs.map(([q, c], i) => (
          <Rise key={q} at={8 + i * 22} dy={30}>
            <div style={{ fontSize: 76, fontWeight: 700, letterSpacing: -1.8, display: 'flex', alignItems: 'center', gap: 28 }}>
              <div style={{ width: 10, height: 74, borderRadius: 5, background: c }} />
              {q}
            </div>
          </Rise>
        ))}
      </Pad>
    </Scene>
  );
};

// 2. The name and the promise.
export const TitleCard: React.FC = () => {
  const f = useCurrentFrame();
  const w = interpolate(f, [16, 50], [0, 760], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <Scene>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
        <Rise at={4} dy={30}>
          <div style={{ fontSize: 150, fontWeight: 800, letterSpacing: -5 }}>
            AIInfra<span style={{ color: C.plan }}>Tools</span>
          </div>
        </Rise>
        <div style={{ height: 4, width: w, margin: '18px auto 30px', background: `linear-gradient(90deg, ${C.plan}, ${C.verify}, ${C.account})`, borderRadius: 2 }} />
        <Rise at={24}>
          <div style={{ fontSize: 46, color: C.ink2, fontWeight: 500 }}>
            <span style={{ color: C.plan }}>Plan</span> → <span style={{ color: C.verify }}>verify</span> → <span style={{ color: C.account }}>account</span> for GPU fleets serving LLMs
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
export const Loop: React.FC = () => {
  const f = useCurrentFrame();
  const stages: { name: string; color: string; tools: string[]; x: number }[] = [
    { name: 'Plan', color: C.plan, tools: ['Inference Sizer', 'FleetScope', 'live-twin'], x: 0 },
    { name: 'Verify', color: C.verify, tools: ['fleetops shadow', 'gpu-health', 'hybrid-tracing'], x: 1 },
    { name: 'Account', color: C.account, tools: ['gpu-ledger', 'harness-ledger', 'aiinfra report'], x: 2 },
  ];
  const dash = (f * 3) % 40;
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
          {stages.map((s, i) => (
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
export const Sizer: React.FC = () => (
  <Scene>
    <Pad style={{ flexDirection: 'row', gap: 60, alignItems: 'center' }}>
      <div style={{ width: 560 }}>
        <Kicker color={C.plan}>Plan · Inference Sizer</Kicker>
        <Title size={56}>GPUs, layout and cost for a model at your latency targets</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, marginTop: 40 }}>
          <Stat at={40} width={520} color={C.plan} value={<><Count to={24} at={40} /> GPUs · <Count to={5} at={40} /> nodes</>} label="DeepSeek-V4-Pro on B200, disaggregated prefill/decode, TTFT 110 ms, TPOT 23 ms" />
          <Stat at={70} width={520} color={C.plan} value={<><Count to={1} at={70} dur={10} /> rack</>} label="Kimi K3 on Vera Rubin NVL72, TTFT 47 ms" />
        </div>
      </div>
      <div style={{ marginTop: 10 }}>
        <Browser src="sizer.jpg" url="hardikashah-eng.github.io/AIInfraTools/sizer" at={10} width={1060} zoomTo={1.05} origin="70% 20%" />
        <Rise at={100}>
          <div style={{ marginTop: 26, fontSize: 24, color: C.ink2 }}>25 models incl. Kimi K3, DeepSeek V4, GLM-5, Qwen3.5 · 17 accelerators incl. Vera Rubin, MI455X, TPU7x</div>
        </Rise>
      </div>
    </Pad>
  </Scene>
);

// 5. Plan: FleetScope, the "Hybrid chat burst" template at 06:02.
export const Fleet: React.FC = () => (
  <Scene>
    <Pad style={{ flexDirection: 'row', gap: 60, alignItems: 'center' }}>
      <div style={{ marginTop: 10 }}>
        <Browser src="fleetscope.jpg" url="hardikashah-eng.github.io/AIInfraTools/fleetscope" at={6} width={1100} zoomFrom={1.0} zoomTo={1.18} origin="62% 62%" />
      </div>
      <div style={{ width: 520 }}>
        <Kicker color={C.plan}>Plan · FleetScope</Kicker>
        <Title size={56}>Replay real traffic on a hybrid fleet</Title>
        <Rise at={36}>
          <div style={{ fontSize: 30, color: C.ink2, lineHeight: 1.45, marginTop: 30 }}>
            On-prem pools, neocloud burst capacity and the link between them, in one graph. Find the bottleneck before your users do.
          </div>
        </Rise>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 36, alignItems: 'flex-start' }}>
          <Chip at={70} color={C.bad}>On-prem H100: KV cache full at 06:02</Chip>
          <Chip at={88} color={C.neo}>Neocloud H200: 90 s cold start</Chip>
          <Chip at={106} color={C.ink2}>What if… · Plan · Calibrate</Chip>
        </div>
      </div>
    </Pad>
  </Scene>
);

// 6. Verify: a shadow test. `aiinfra report --demo`: predicted TPOT −22.3%, measured +7.8% → roll back, recalibrate.
export const Verify: React.FC = () => {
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
        <Title size={60}>Test the change on real traffic before it ships</Title>
        <div style={{ display: 'flex', gap: 80, marginTop: 70 }}>
          <div style={{ width: 860 }}>
            <Rise at={20}><div style={{ fontSize: 26, color: C.ink2, marginBottom: 26 }}>Candidate vs baseline at matched load</div></Rise>
            {bars.map((b, i) => {
              const p = prog(f, 34 + i * 10, 26);
              const m = prog(f, 64 + i * 10, 26);
              return (
                <div key={b.label} style={{ display: 'flex', alignItems: 'center', marginBottom: 34, opacity: prog(f, 30 + i * 10) }}>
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
          <div style={{ width: 640 }}>
            <Rise at={40}><div style={{ fontSize: 26, color: C.ink2, marginBottom: 26 }}>Canary steps on llm-d and Argo Rollouts</div></Rise>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {steps.map((s, i) => (
                <Rise key={s} at={56 + i * 12} dy={12}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 20, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 14, padding: '14px 22px' }}>
                    <div style={{ fontFamily: MONO, fontSize: 30, fontWeight: 700, color: C.verify, width: 100 }}>{s}</div>
                    <div style={{ fontFamily: MONO, fontSize: 22, color: i === 0 ? C.ink2 : C.account }}>{i === 0 ? 'start' : 'waits for: approve --by <person>'}</div>
                  </div>
                </Rise>
              ))}
            </div>
            <Rise at={120}><div style={{ fontSize: 26, color: C.ink, marginTop: 26, fontWeight: 600 }}>The tools never approve on their own.</div></Rise>
          </div>
        </div>
      </Pad>
      <Source at={40}>Figures: aiinfra report --demo</Source>
    </Scene>
  );
};

// 7. Diagnose: `aiinfra demo` on a real week of Microsoft's Philly GPU cluster trace.
export const Diagnose: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.verify}>Verify · fleetops + gpu-health</Kicker>
      <Title size={60}>A real week of a 552-machine GPU cluster</Title>
      <div style={{ display: 'flex', gap: 28, marginTop: 70 }}>
        <Stat at={24} width={400} value={<Count to={315422} at={24} dur={40} />} label="GPU-hours of training attempts" />
        <Stat at={44} width={400} color={C.bad} value={<Count to={20} at={44} suffix="%" />} label="of them in attempts that failed or restarted" />
        <Stat at={64} width={400} color={C.verify} value={<Count to={9} at={64} dur={16} />} label="incidents found; 6 were one namespace's jobs, not the hardware" />
        <Stat at={84} width={400} color={C.good} value={<Count to={6914} at={84} prefix="$" />} label="a week back from a plan: cap one namespace's retries" />
      </div>
      <Rise at={120}>
        <div style={{ marginTop: 60, display: 'flex', alignItems: 'center', gap: 20, fontSize: 30, color: C.ink2 }}>
          <span style={{ fontFamily: MONO, color: C.account }}>observe → diagnose → simulate → approve → optimize → verify</span>
        </div>
      </Rise>
    </Pad>
    <Source at={30}>aiinfra demo · Philly cluster trace, 2017-11-08 → 11-15</Source>
  </Scene>
);

// 8. Account: gpu-ledger (demo org) and harness-ledger (aiinfra report --demo).
export const Account: React.FC = () => {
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
        <Title size={60}>Every GPU-hour, by team: useful, idle or lost</Title>
        <div style={{ marginTop: 70, width: 1680 }}>
          <div style={{ display: 'flex', height: 86, borderRadius: 14, overflow: 'hidden', gap: 4 }}>
            {split.map(([k, v, c]) => (
              <div key={k} style={{ width: `${v * p}%`, minWidth: v * p > 0 ? 18 : 0, background: c, display: 'flex', alignItems: 'center', paddingLeft: 22, fontSize: 30, fontWeight: 700, color: '#0b1120', whiteSpace: 'nowrap', overflow: 'hidden' }}>
                {v >= 10 ? `${k} ${v}%` : ''}
              </div>
            ))}
          </div>
          <Rise at={60}><div style={{ fontSize: 24, color: C.muted, marginTop: 14 }}>18,781 GPU-hours, $25,462 in a week · lost 1%</div></Rise>
        </div>
        <div style={{ display: 'flex', gap: 28, marginTop: 56 }}>
          <Stat at={80} width={820} color={C.account} value={<Count to={24192} at={80} prefix="$" suffix="/mo" />} label="neocloud H100 commitment only half used: the biggest saving it found" />
          <Stat at={104} width={820} color={C.account} value={<><Count to={0.46} at={104} decimals={2} prefix="$" /> per resolved task</>} label="agent harness at the API (83% resolved), and when self-hosting pays" />
        </div>
      </Pad>
      <Source at={40}>gpu-ledger demo (an org with planted waste) · aiinfra report --demo</Source>
    </Scene>
  );
};

// 9. Deploy anywhere: v0.4.0's up.sh, and hybrid hub + sites.
export const Deploy: React.FC = () => {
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
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>New in 0.4.0 · deploy anywhere</Kicker>
        <Title size={60}>One command on any cloud, neocloud or rack</Title>
        <div style={{ display: 'flex', gap: 60, marginTop: 56 }}>
          <div>
            <Terminal at={16} width={960} fontSize={26} lines={[
              { cmd: 'deploy/cloud/up.sh gcp' },
              { out: '==> creating GKE Autopilot cluster aiinfratools', color: C.muted },
              { out: '==> hub gcp-us-central1: fleetops, Grafana, pages', color: C.good },
              { cmd: 'deploy/cloud/up.sh k8s --site onprem-sd --hub $HUB' },
              { out: '==> site onprem-sd: collector only', color: C.good },
            ]} />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 30, width: 960 }}>
              {targets.map(([t, c], i) => <Chip key={t} at={110 + i * 6} color={c} size={24}>{t}</Chip>)}
            </div>
          </div>
          <div style={{ position: 'relative', width: 680, height: 560, opacity: prog(f, 60) }}>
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
            <Rise at={130} style={{ position: 'absolute', left: -40, top: 500, width: 760, textAlign: 'center' }}>
              <div style={{ fontSize: 22, color: C.ink2 }}>sites send GPU metrics out over HTTPS; nothing connects in</div>
            </Rise>
          </div>
        </div>
      </Pad>
    </Scene>
  );
};

// 10. For agents: the MCP server.
export const Agents: React.FC = () => (
  <Scene>
    <Pad style={{ alignItems: 'center', justifyContent: 'center' }}>
      <Kicker color={C.verify}>For agents</Kicker>
      <Title size={64}>Give Claude, Cursor or any MCP client the whole toolkit</Title>
      <div style={{ marginTop: 60 }}>
        <Terminal at={20} width={1400} fontSize={34} lines={[{ cmd: 'claude mcp add aiinfra -- npx -y aiinfra-tools mcp' }]} />
      </div>
      <div style={{ display: 'flex', gap: 22, marginTop: 50 }}>
        <Chip at={70} color={C.verify} size={30}>20 MCP tools</Chip>
        <Chip at={80} color={C.plan} size={30}>21 JSON Schemas</Chip>
        <Chip at={90} color={C.account} size={30}>live actions stay with people</Chip>
      </div>
    </Pad>
  </Scene>
);

// 11. Try it.
export const Outro: React.FC = () => {
  const { durationInFrames } = useVideoConfig();
  return (
    <Scene fade={durationInFrames > 60 ? 14 : 8}>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
        <Rise at={6}><div style={{ fontSize: 50, color: C.ink2, fontWeight: 500 }}>Try the whole loop on a real cluster week</div></Rise>
        <div style={{ marginTop: 40 }}>
          <Terminal at={18} width={1000} fontSize={44} lines={[{ cmd: 'npx aiinfra-tools demo' }]} />
        </div>
        <Rise at={56}>
          <div style={{ fontSize: 40, fontWeight: 700, marginTop: 56, fontFamily: MONO }}>
            github.com/<span style={{ color: C.plan }}>hardikashah-eng/AIInfraTools</span>
          </div>
        </Rise>
        <Rise at={72}><div style={{ fontSize: 26, color: C.muted, marginTop: 22 }}>Inference Sizer and FleetScope run in your browser · Apache-2.0</div></Rise>
      </AbsoluteFill>
    </Scene>
  );
};
