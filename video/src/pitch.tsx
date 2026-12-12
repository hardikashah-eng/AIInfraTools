// The pitch videos: everything AIInfraTools does, in about two minutes, for three audiences (src/pitch-index.mjs puts
// the scenes in order for each). Platform and infra teams (PitchInfra), AI infrastructure leaders and buyers
// (PitchLeaders), and investors (PitchInvestors) share the product scenes and get their own hook, value scene and call
// to action. Landscape only (1920×1080).
//
// Every figure comes from running the tools in this repository on main (v0.7.0 and what is unreleased) on their bundled
// data; a line on screen says which: `aiinfra demo` (a real week of Microsoft's Philly GPU cluster, 552 machines),
// `aiinfra report --demo` and `aiinfra suggest --demo` (a synthetic agent workload), and the bundled examples of
// `fleetops nvsentinel-coverage` and `aiinfra inference dynamo-preflight` (synthetic fleets). Counts (commands, MCP
// tools, skills, tests, releases) are the repository's own on Dec 12, 2026: mcp/catalog.mjs, the MCP server's
// tools/list, skills/, the test files, gpu-health/src/vendors.mjs and CHANGELOG.md. The "just landed" scene names the
// last two pull requests merged that day (#186, #187), after the release notes' last version. Screenshots: scripts/screenshots.py (--pitch for Infrascry, the deploy page and the Path Doctor).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { Browser, Chip, Kicker, prog, Rise, Scene, Source, Stat, Terminal, Title } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <AbsoluteFill style={{ padding: '72px 120px 120px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>
);
const Row: React.FC<{ children: React.ReactNode; gap?: number; style?: React.CSSProperties }> = ({ children, gap = 24, style }) => (
  <div style={{ display: 'flex', gap, ...style }}>{children}</div>
);
const Card: React.FC<{ at: number; children: React.ReactNode; color?: string; style?: React.CSSProperties }> = ({ at, children, color = C.line, style }) => {
  const p = prog(useCurrentFrame(), at, 16);
  return (
    <div style={{ opacity: p, transform: `translateY(${(1 - p) * 24}px)`, background: C.panel, border: `1px solid ${C.line}`, borderTop: `5px solid ${color}`, borderRadius: 16, padding: '20px 24px', boxSizing: 'border-box', ...style }}>
      {children}
    </div>
  );
};
const CardHead: React.FC<{ color?: string; children: React.ReactNode }> = ({ color = C.ink, children }) => <div style={{ fontSize: 30, fontWeight: 700, color, lineHeight: 1.2 }}>{children}</div>;
const CardBody: React.FC<{ children: React.ReactNode }> = ({ children }) => <div style={{ fontSize: 23, color: C.ink2, marginTop: 10, lineHeight: 1.35 }}>{children}</div>;
const Cmd: React.FC<{ at: number; children: string; size?: number }> = ({ at, children, size = 26 }) => (
  <Rise at={at}>
    <div style={{ display: 'inline-block', padding: '10px 20px', borderRadius: 10, background: '#070b16', border: `1px solid ${C.line}`, fontFamily: MONO, fontSize: size, color: C.ink2 }}>
      <span style={{ color: C.plan }}>$ </span>{children}
    </div>
  </Rise>
);
const REPO = 'github.com/hardikashah-eng/AIInfraTools';

// ---- hooks: one per audience, fully drawn on frame 0 (the thumbnail a feed shows before it plays) ------------------

const Pain: React.FC<{ at: number; color: string; head: React.ReactNode; body: string; big?: boolean }> = ({ at, color, head, body, big }) => (
  <Card at={at} color={color} style={{ flex: 1, ...(big ? { minHeight: 220, padding: '28px 32px' } : {}) }}>
    {big ? <div style={{ fontSize: 38, fontWeight: 800, color }}>{head}</div> : <CardHead color={color}>{head}</CardHead>}
    {big ? <div style={{ fontSize: 28, color: C.ink2, marginTop: 12, lineHeight: 1.35 }}>{body}</div> : <CardBody>{body}</CardBody>}
  </Card>
);

export const PHookInfra: React.FC = () => (
  <Scene fadeIn={false}>
    <Pad>
      <Kicker color={C.plan} at={0}>For the teams who run AI inference</Kicker>
      <Title at={0} size={84}>Your GPU fleet already tells you what's wrong.</Title>
      <Rise at={0}>
        <div style={{ fontSize: 44, fontWeight: 600, color: C.ink2, marginTop: 22, lineHeight: 1.2 }}>
          In a dozen tools, with five names for one GPU, and <span style={{ color: C.bad }}>nobody joins them.</span>
        </div>
      </Rise>
      <Row style={{ marginTop: 56 }}>
        <Pain at={0} color={C.bad} head="20% of GPU-hours" body="went to training attempts that failed or restarted, in one real week" />
        <Pain at={0} color={C.account} head="Upgrades break quietly" body="vLLM, SGLang, NVIDIA Dynamo and CUDA change under you every month" />
        <Pain at={0} color={C.neo} head="Blind GPU nodes" body="no fault detection, and nothing says so" />
        <Pain at={0} color={C.verify} head="Requests spill across sites" body="on-prem, neoclouds, APIs: which attempt cost the user time?" />
      </Row>
    </Pad>
    <Source at={0}>20%: a real week of Microsoft's Philly GPU cluster (552 machines), from `aiinfra demo`</Source>
  </Scene>
);

export const PHookLead: React.FC = () => (
  <Scene fadeIn={false}>
    <Pad>
      <Kicker color={C.account} at={0}>For AI infrastructure leaders</Kicker>
      <Title at={0} size={84}>You pay for every GPU-hour and every token.</Title>
      <Rise at={0}>
        <div style={{ fontSize: 56, fontWeight: 800, marginTop: 24, letterSpacing: -1, lineHeight: 1.15 }}>
          How much of it is waste, <span style={{ color: C.account }}>and who signs off the fix?</span>
        </div>
      </Rise>
      <Row style={{ marginTop: 60 }} gap={28}>
        <Stat at={0} value="20%" label="of a real cluster's GPU-hours in failed or restarted attempts" color={C.bad} width={520} />
        <Stat at={0} value="$6,914/wk" label="one fix, found, priced and queued for a person to approve" color={C.account} width={520} />
        <Stat at={0} value="$0.46" label="per resolved agent task, measured, not estimated" color={C.plan} width={520} />
      </Row>
    </Pad>
    <Source at={0}>A real week of Microsoft's Philly GPU cluster (`aiinfra demo`) · a synthetic agent workload (`aiinfra report --demo`)</Source>
  </Scene>
);

export const PHookInvest: React.FC = () => (
  <Scene fadeIn={false}>
    <Pad>
      <Kicker color={C.verify} at={0}>AIInfraTools</Kicker>
      <Title at={0} size={92}>Every company is becoming an inference operator.</Title>
      <Rise at={0}>
        <div style={{ fontSize: 44, fontWeight: 600, color: C.ink2, marginTop: 30, lineHeight: 1.3, maxWidth: 1600 }}>
          Fleets span on-prem, neoclouds, cloud regions and API providers, on NVIDIA, AMD, TPU, Gaudi and Trainium.
          Each vendor ships a tool for its own box.
        </div>
      </Rise>
      <Rise at={0}>
        <div style={{ fontSize: 60, fontWeight: 800, marginTop: 44, letterSpacing: -1 }}>
          Nobody runs <span style={{ color: C.verify }}>the whole fleet.</span>
        </div>
      </Rise>
    </Pad>
  </Scene>
);

// ---- investors: why now -------------------------------------------------------------------------------------------

export const PWhyNow: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.verify} at={2}>Why now</Kicker>
      <Title at={8} size={72}>The workload, the fleet and the stack all changed at once.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 26, marginTop: 50 }}>
        <Pain at={30} color={C.plan} head="Agents, not chat" big body="long, cache-heavy sessions with tool calls: sized and billed like chat, they waste GPUs and tokens" />
        <Pain at={46} color={C.neo} head="Hybrid by default" big body="on-prem, neoclouds, cloud regions and API providers serve the same model behind one gateway" />
        <Pain at={62} color={C.verify} head="Many accelerators" big body="NVIDIA, AMD, Cloud TPU, Intel Gaudi and AWS Trainium in one budget" />
        <Pain at={78} color={C.account} head="A stack that moves weekly" big body="vLLM 0.34 and 0.35, SGLang 1.0 and NVIDIA Dynamo 1.7 all shipped within four weeks (Nov–Dec 2026)" />
      </div>
    </Pad>
  </Scene>
);

// ---- what it is ---------------------------------------------------------------------------------------------------

export const PIntro: React.FC = () => {
  const reads = ['DCGM', 'AMD exporter', 'NVSentinel', 'Kubernetes + DRA', 'llm-d', 'vLLM', 'SGLang', 'NVIDIA Dynamo', 'LiteLLM', 'Prometheus', 'OpenTelemetry', 'Langfuse', 'Claude Code', 'Slurm', 'OpenCost', 'cloud bills (FOCUS)'];
  const reports = ['Grafana', 'Slack', 'Lark', 'Langfuse', 'Claude Code', 'pull requests', 'Argo Rollouts', 'Flagger', 'KServe'];
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: 100, fontWeight: 800, letterSpacing: -2 }}>AIInfraTools</div></Rise>
        <Rise at={10}><div style={{ fontSize: 46, fontWeight: 600, color: C.ink2, marginTop: 4 }}>The open-source operations toolkit for AI inference fleets.</div></Rise>
        <Rise at={30}><div style={{ fontSize: 40, fontWeight: 700, marginTop: 40 }}>It reads what you already run. <span style={{ color: C.plan }}>Nothing to replace.</span></div></Rise>
        <Row gap={12} style={{ flexWrap: 'wrap', marginTop: 24, maxWidth: 1680 }}>
          {reads.map((t, i) => <Chip key={t} at={44 + i * 3} color={C.verify} size={25}>{t}</Chip>)}
        </Row>
        <Rise at={100}><div style={{ fontSize: 34, fontWeight: 700, marginTop: 34, color: C.ink2 }}>And reports where you already look</div></Rise>
        <Row gap={12} style={{ flexWrap: 'wrap', marginTop: 18, maxWidth: 1680 }}>
          {reports.map((t, i) => <Chip key={t} at={108 + i * 3} color={C.plan} size={25}>{t}</Chip>)}
        </Row>
      </Pad>
    </Scene>
  );
};

// ---- the loop: every feature in one picture -----------------------------------------------------------------------

const STAGES: { name: string; color: string; tools: string[] }[] = [
  { name: 'Observe', color: C.verify, tools: ['one fleet data layer', 'Infrascry queries', 'GPU health', 'hybrid tracing', 'one log view'] },
  { name: 'Diagnose', color: C.bad, tools: ['root cause', 'blast radius', 'Path Doctor', 'harness doctor', 'coverage checks'] },
  { name: 'Simulate', color: C.plan, tools: ['Inference Sizer', 'FleetScope', 'what-if', 'failure domains', 'spillover'] },
  { name: 'Approve', color: C.account, tools: ['approval queue', 'two-person rule', 'hash-chained audit', 'policy gate'] },
  { name: 'Optimize', color: C.good, tools: ['suggest · advise', 'tune', 'power caps', 'KV tiers', 'speculative decoding'] },
  { name: 'Verify', color: C.verify, tools: ['shadow canary', 'quality gate', 'calibration', 'upgrade preflights'] },
  { name: 'Account', color: C.neo, tools: ['GPU ledger', 'FOCUS billing', 'cost per task', 'evidence packs'] },
];
export const PLoop: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan} at={2}>Every feature, one loop</Kicker>
        <Title at={8} size={66}>Observe, diagnose, simulate, approve, optimize, verify. Then account.</Title>
        <div style={{ position: 'relative', marginTop: 54 }}>
          <div style={{ position: 'absolute', left: 0, right: 0, top: 40, height: 4, background: `linear-gradient(90deg, ${STAGES.map(s => s.color).join(', ')})`, transform: `scaleX(${prog(f, 24, 60)})`, transformOrigin: 'left', borderRadius: 2 }} />
          <Row gap={18}>
            {STAGES.map((s, i) => (
              <Card key={s.name} at={28 + i * 12} color={s.color} style={{ flex: 1, minHeight: 400, marginTop: 64 }}>
                <div style={{ fontSize: 31, fontWeight: 800, color: s.color }}>{s.name}</div>
                <div style={{ marginTop: 16 }}>
                  {s.tools.map(t => <div key={t} style={{ fontSize: 22, color: C.ink2, lineHeight: 1.3, marginTop: 12 }}>{t}</div>)}
                </div>
              </Card>
            ))}
          </Row>
        </div>
      </Pad>
      <Source at={140}>Dry run by default: a person approves every change.</Source>
    </Scene>
  );
};

// ---- observe & ask ------------------------------------------------------------------------------------------------

const NAMES = [
  { src: 'DCGM', name: 'node-a / gpu 2', color: C.plan },
  { src: 'NVSentinel', name: 'GPU-a200c1d2e…', color: C.verify },
  { src: 'Kernel log', name: 'PCI 0000:38:00.0', color: C.account },
  { src: 'Kubernetes', name: 'pod serving/chat-0', color: C.neo },
  { src: 'llm-d', name: 'pool chat · tenants', color: C.good },
];
export const PObserve: React.FC = () => {
  const f = useCurrentFrame();
  const j = prog(f, 70, 24);
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify} at={2}>Observe & ask</Kicker>
        <Title at={8} size={64}>One GPU, one identity, across every source.</Title>
        <Row gap={50} style={{ marginTop: 40, alignItems: 'flex-start' }}>
          <div style={{ width: 560 }}>
            {NAMES.map((n, i) => (
              <Rise key={n.src} at={24 + i * 7}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 14, padding: '12px 18px', borderRadius: 12, background: C.panel, border: `2px solid ${j > 0 ? C.good : n.color}` }}>
                  <div style={{ width: 160, fontSize: 25, fontWeight: 700, color: n.color }}>{n.src}</div>
                  <div style={{ fontSize: 22, fontFamily: MONO, color: C.ink2 }}>{n.name}</div>
                </div>
              </Rise>
            ))}
            <Rise at={74}>
              <div style={{ marginTop: 10, padding: '14px 18px', borderRadius: 12, background: `${C.good}22`, border: `2px solid ${C.good}`, fontSize: 28, fontWeight: 800, color: C.good }}>
                = one GPU, at the moment of the fault
              </div>
            </Rise>
          </div>
          <div>
            <Browser src="infrascry.jpg" url="Infrascry · query your AI infrastructure" at={40} width={1040} zoomTo={1.04} origin="60% 40%" />
            <Row gap={12} style={{ flexWrap: 'wrap', marginTop: 22, maxWidth: 1040 }}>
              <Chip at={110} color={C.verify} size={23}>Ask in plain English</Chip>
              <Chip at={116} color={C.verify} size={23}>live · historical · offline file</Chip>
              <Chip at={122} color={C.verify} size={23}>model-written queries, optional</Chip>
              <Chip at={128} color={C.verify} size={23}>every answer shows its query</Chip>
            </Row>
          </div>
        </Row>
      </Pad>
      <Source at={60}>Infrascry on its synthetic demo fleet. The model only writes the query; records never leave the machine.</Source>
    </Scene>
  );
};

// ---- diagnose -----------------------------------------------------------------------------------------------------

export const PDiagnose: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.bad} at={2}>Diagnose</Kicker>
      <Title at={8} size={64}>From a failure spike to the cause, and the safe move.</Title>
      <Row gap={40} style={{ marginTop: 40, alignItems: 'flex-start' }}>
        <Terminal at={24} width={940} fontSize={23} cps={60} lines={[
          { cmd: 'npx aiinfra-tools demo' },
          { out: '552 machines · 315,422 GPU-hours of training attempts', color: C.ink2 },
          { out: '20% in attempts that failed or were restarted', color: C.bad },
          { out: '9 incidents. 6: one namespace failing in bulk', color: C.ink },
          { out: '  One namespace (6214e9) owns 96% of the failures', color: C.account },
          { out: '10 flaky nodes: 10% of failed attempts, 1.4% of GPU-hours', color: C.ink },
        ]} />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 18 }}>
          <Card at={90} color={C.neo}><CardHead color={C.neo}>Blast radius</CardHead><CardBody>one GPU → the pools, tenants and priority bands it touches, and the safe move</CardBody></Card>
          <Card at={104} color={C.bad}><CardHead color={C.bad}>16 of 36 GPUs unwatched</CardHead><CardBody>NVSentinel coverage: a monitor left paused after a driver upgrade, a crash-looping pod, DCGM 3.x</CardBody></Card>
          <Card at={118} color={C.verify}><CardHead color={C.verify}>Hybrid Path Doctor</CardHead><CardBody>which attempt of a cross-site request cost the user time, and why</CardBody></Card>
        </div>
      </Row>
    </Pad>
    <Source at={60}>Left: a real week of the Philly cluster (`aiinfra demo`). Right: the bundled example fleets (synthetic).</Source>
  </Scene>
);

// ---- simulate -----------------------------------------------------------------------------------------------------

export const PPlan: React.FC = () => {
  const ops = ['spillover plans', 'data residency', 'failure domains', 'cold starts', 'KV cache tiers', 'speculative decoding', 'LoRA placement', 'MIG packing', 'carbon-aware batch', 'provider exit'];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan} at={2}>Simulate before you buy</Kicker>
        <Title at={8} size={64}>Size it, replay it, break it. Before it's real.</Title>
        <Row gap={36} style={{ marginTop: 38 }}>
          <div>
            <Browser src="sizer.jpg" url="Inference Sizer" at={24} width={820} zoomTo={1.05} />
            <Rise at={40}><div style={{ fontSize: 24, color: C.ink2, marginTop: 14 }}>GPUs and layout for a model at TTFT and TPOT targets</div></Rise>
          </div>
          <div>
            <Browser src="fleetscope.jpg" url="FleetScope" at={36} width={820} zoomTo={1.05} />
            <Rise at={52}><div style={{ fontSize: 24, color: C.ink2, marginTop: 14 }}>Replay real traffic on a hybrid fleet: on-prem + neocloud</div></Rise>
          </div>
        </Row>
        <Row gap={12} style={{ flexWrap: 'wrap', marginTop: 30 }}>
          {ops.map((t, i) => <Chip key={t} at={90 + i * 5} color={C.plan} size={23}>{t}</Chip>)}
        </Row>
      </Pad>
      <Source at={70}>The Sizer's own example: DeepSeek-V4-Pro on B200. It also sizes Gaudi 3, Trainium and SambaNova SN50 (marked estimated).</Source>
    </Scene>
  );
};

// ---- upgrades -----------------------------------------------------------------------------------------------------

const UPGRADES: { head: string; body: string; color: string }[] = [
  { head: 'vLLM 0.34 & 0.35', body: 'block size 16 → 64 splits P/D roles; removed flags, models, backends', color: C.plan },
  { head: 'SGLang 1.0', body: 'removed flags and choice values, and their replacements', color: C.plan },
  { head: 'NVIDIA Dynamo 1.7', body: 'the breaking-change ledger against your deployments: 3 blocking in the example', color: C.verify },
  { head: 'CUDA & drivers', body: 'will each engine image start on the nodes it can schedule to?', color: C.verify },
  { head: 'Engine probes', body: 'liveness that restarts a pod before the model loads', color: C.account },
  { head: 'Dashboards & alerts', body: 'panels and alerts that exporter renames left blank', color: C.account },
  { head: 'DCGM collectors', body: 'which health checks the exporter list leaves blind', color: C.neo },
  { head: 'DRA device health', body: 'Kubernetes taints against the fleet\'s own evidence', color: C.neo },
];
export const PUpgrades: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.account} at={2}>Upgrades that break quietly</Kicker>
      <Title at={8} size={64}>Know what an upgrade breaks before it rolls out.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 22, marginTop: 46 }}>
        {UPGRADES.map((u, i) => (
          <Card key={u.head} at={26 + i * 8} color={u.color} style={{ minHeight: 210 }}>
            <CardHead color={u.color}>{u.head}</CardHead>
            <CardBody>{u.body}</CardBody>
          </Card>
        ))}
      </div>
      <Rise at={110}><div style={{ marginTop: 34 }}><Cmd at={110}>aiinfra inference vllm-preflight --profile deploy/ --target 0.35 --fail</Cmd></div></Rise>
    </Pad>
    <Source at={80}>Each check reads the manifests and configs you already have, in CI, and starts nothing. Example: the bundled Dynamo 1.6.2 fleet.</Source>
  </Scene>
);

// ---- approve & optimize -------------------------------------------------------------------------------------------

export const PApprove: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.good} at={2}>Approve, then optimize</Kicker>
      <Title at={8} size={64}>Every change is a dry run until a person says yes.</Title>
      <Row gap={36} style={{ marginTop: 44, alignItems: 'stretch' }}>
        <Card at={24} color={C.account} style={{ width: 760 }}>
          <div style={{ fontSize: 24, color: C.muted, letterSpacing: 2, textTransform: 'uppercase', fontWeight: 700 }}>Plan · queued for approval</div>
          <div style={{ fontSize: 36, fontWeight: 700, marginTop: 14, lineHeight: 1.2 }}>Cap retries for namespace 6214e9</div>
          <div style={{ fontSize: 84, fontWeight: 800, color: C.account, marginTop: 10, letterSpacing: -2 }}>$6,914<span style={{ fontSize: 40, color: C.ink2 }}> a week</span></div>
          <div style={{ marginTop: 20, fontFamily: MONO, fontSize: 20, color: C.ink2, lineHeight: 1.5 }}>
            aiinfra gpu-health actions approve<br />&nbsp;&nbsp;'rollout-stage:…#1' --by "Your Name"
          </div>
        </Card>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {[
            ['Cap tool results at ~1,500 tokens', '−22% cost · about $498 a month'],
            ['Keep the prompt prefix byte-identical', '−21% cost · about $483 a month'],
            ['Compact long contexts after pauses', 'TTFT −18%'],
            ['1-hour cache writes through long pauses', 'TTFT −13% · about $182 a month'],
          ].map(([h, b], i) => (
            <Card key={h} at={52 + i * 12} color={C.good} style={{ padding: '14px 22px' }}>
              <div style={{ fontSize: 27, fontWeight: 700 }}>{h}</div>
              <div style={{ fontSize: 23, color: C.good, marginTop: 4, fontWeight: 600 }}>{b}</div>
            </Card>
          ))}
        </div>
      </Row>
      <Row gap={12} style={{ marginTop: 28 }}>
        {['two-person approvals', 'hash-chained audit log', 'never applies on its own', 'suggestions in Claude Code, PRs, Grafana, Slack'].map((t, i) => <Chip key={t} at={110 + i * 6} color={C.account} size={23}>{t}</Chip>)}
      </Row>
    </Pad>
    <Source at={70}>Left: `aiinfra demo` on the real Philly week. Right: `aiinfra suggest --demo`, a synthetic agent workload.</Source>
  </Scene>
);

// ---- verify -------------------------------------------------------------------------------------------------------

export const PVerify: React.FC = () => {
  const f = useCurrentFrame();
  const v = prog(f, 70, 18);
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify} at={2}>Verify</Kicker>
        <Title at={8} size={64}>Prove the change worked, at matched load.</Title>
        <Row gap={40} style={{ marginTop: 44, alignItems: 'center' }}>
          <Card at={24} color={C.verify} style={{ width: 980 }}>
            <div style={{ fontSize: 24, color: C.muted, letterSpacing: 2, textTransform: 'uppercase', fontWeight: 700 }}>Shadow verdict · baseline → candidate</div>
            {[['TPOT', '+7.8%', 'worse', C.bad], ['TTFT', '+7.0%', 'inconclusive', C.account], ['end-to-end', '+6.8%', 'inconclusive', C.account], ['error rate', '–', 'same', C.good]].map(([m, d, w, c], i) => (
              <Rise key={m} at={34 + i * 6}>
                <div style={{ display: 'flex', fontSize: 32, marginTop: 14 }}>
                  <div style={{ width: 260, color: C.ink2 }}>{m}</div>
                  <div style={{ width: 200, fontFamily: MONO, fontWeight: 700 }}>{d}</div>
                  <div style={{ color: c as string, fontWeight: 700 }}>{w}</div>
                </div>
              </Rise>
            ))}
          </Card>
          <div style={{ opacity: v, transform: `scale(${0.8 + 0.2 * v})` }}>
            <div style={{ fontSize: 96, fontWeight: 800, color: C.bad, letterSpacing: -2 }}>Roll back</div>
            <div style={{ fontSize: 30, color: C.ink2, marginTop: 8, lineHeight: 1.3, maxWidth: 560 }}>The prediction was off (TPOT −22% predicted, +7.8% measured): recalibrate the Sizer.</div>
          </div>
        </Row>
        <Row gap={12} style={{ marginTop: 40 }}>
          {['Argo Rollouts', 'Flagger', 'KServe', 'quality gate on real tasks', 'calibration from measurements'].map((t, i) => <Chip key={t} at={110 + i * 6} color={C.verify} size={24}>{t}</Chip>)}
        </Row>
      </Pad>
      <Source at={60}>`aiinfra report --demo`: a synthetic shadow run.</Source>
    </Scene>
  );
};

// ---- account & govern ---------------------------------------------------------------------------------------------

export const PAccount: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.neo} at={2}>Account</Kicker>
      <Title at={8} size={64}>Every GPU-hour and every token, charged back.</Title>
      <Row gap={26} style={{ marginTop: 50 }}>
        <Stat at={24} value="$0.46" label="per resolved agent task, 83% resolved" color={C.plan} width={400} />
        <Stat at={34} value="3 ways" label="useful, idle and lost GPU-hours, by team and person" color={C.neo} width={400} />
        <Stat at={44} value="FOCUS" label="cloud bills reconciled with the AI gateway's spend" color={C.account} width={400} />
        <Stat at={54} value="Break-even" label="when self-hosting an open model beats the API" color={C.verify} width={400} />
      </Row>
      <Row gap={12} style={{ flexWrap: 'wrap', marginTop: 40 }}>
        {['Kubernetes', 'DCGM', 'vLLM', 'Slurm', 'OpenCost', 'AWS · GCP · Azure bills', 'LiteLLM FOCUS export', 'Claude Code · Codex logs'].map((t, i) => <Chip key={t} at={90 + i * 5} color={C.neo} size={23}>{t}</Chip>)}
      </Row>
    </Pad>
    <Source at={60}>$0.46: `aiinfra report --demo` (synthetic agent workload).</Source>
  </Scene>
);

const GOV: { head: string; body: string; color: string }[] = [
  { head: 'Policy gate', body: 'residency leaks through fallbacks, approved models, pinned images: SARIF in code scanning', color: C.verify },
  { head: 'Gateway key audit', body: 'data-class access, budgets, expiry, stale and unowned keys', color: C.verify },
  { head: 'AI bill of materials', body: 'what each site serves, CycloneDX 1.6, OSV advisories', color: C.plan },
  { head: 'Signed evidence packs', body: 'mapped to ISO/IEC 42001, SOC 2, NIST AI RMF, EU AI Act', color: C.plan },
  { head: 'Provider exit readiness', body: 'concentration, lock-in, and whether you can leave within the notice', color: C.account },
  { head: 'Every change approved', body: 'two-person rule and a hash-chained audit you can verify', color: C.account },
];
export const PGovern: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.verify} at={2}>Govern</Kicker>
      <Title at={8} size={64}>Hybrid AI you can show an auditor.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 24, marginTop: 48 }}>
        {GOV.map((g, i) => (
          <Card key={g.head} at={24 + i * 9} color={g.color} style={{ minHeight: 200 }}>
            <CardHead color={g.color}>{g.head}</CardHead>
            <CardBody>{g.body}</CardBody>
          </Card>
        ))}
      </div>
    </Pad>
    <Source at={80}>`aiinfra inference policy`, `keys`, `bom`, `evidence`, `exit` · gpu-health approvals and `audit verify`</Source>
  </Scene>
);

// ---- agents -------------------------------------------------------------------------------------------------------

export const PAgents: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.plan} at={2}>Agent-native</Kicker>
      <Title at={8} size={64}>Built for people, and for the agents working with them.</Title>
      <Row gap={26} style={{ marginTop: 50 }}>
        <Stat at={24} value="52" label="MCP tools for Claude, Cursor and any MCP client" color={C.plan} width={400} />
        <Stat at={34} value="185" label="commands: each typed, read-only, or excluded with a reason" color={C.verify} width={400} />
        <Stat at={44} value="9" label="Agent Skills, one per tool and workflow" color={C.account} width={400} />
        <Stat at={54} value="0" label="changes an agent can apply on its own" color={C.good} width={400} />
      </Row>
      <Row gap={12} style={{ marginTop: 40 }}>
        {['Claude Code status line', 'Claude Code hook', 'GitHub Action on pull requests', 'read · simulate · plan only'].map((t, i) => <Chip key={t} at={90 + i * 6} color={C.plan} size={24}>{t}</Chip>)}
      </Row>
    </Pad>
    <Source at={60}>Counts from the repository: mcp/catalog.mjs, the MCP server's tool list, skills/.</Source>
  </Scene>
);

// ---- deploy -------------------------------------------------------------------------------------------------------

export const PDeploy: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.plan} at={2}>Runs anywhere</Kicker>
      <Title at={8} size={64}>One command, a page that writes it, or one file.</Title>
      <Row gap={44} style={{ marginTop: 40, alignItems: 'flex-start' }}>
        <Browser src="deploy.jpg" url="Deploy AIInfraTools" at={22} width={920} zoomTo={1.04} origin="70% 30%" />
        <div style={{ flex: 1 }}>
          <Cmd at={34} size={25}>npx aiinfra-tools scan</Cmd>
          <div style={{ height: 14 }} />
          <Cmd at={40} size={25}>npx aiinfra-tools up</Cmd>
          <div style={{ height: 14 }} />
          <Cmd at={48} size={25}>npx aiinfra-tools doctor</Cmd>
          <Rise at={64}><div style={{ fontSize: 28, fontWeight: 700, marginTop: 34 }}>Single-file binaries</div></Rise>
          <Rise at={70}><div style={{ fontSize: 24, color: C.ink2, marginTop: 6 }}>Linux, macOS and Windows. No Node.js needed.</div></Rise>
          <Rise at={84}><div style={{ fontSize: 28, fontWeight: 700, marginTop: 28 }}>Helm chart and Terraform</div></Rise>
          <Rise at={90}><div style={{ fontSize: 24, color: C.ink2, marginTop: 6, lineHeight: 1.35 }}>GCP, AWS, Azure, neoclouds, on-prem, one GPU server, or every site joined to one hub.</div></Rise>
          <Rise at={104}><div style={{ fontSize: 28, fontWeight: 700, marginTop: 28 }}>In the browser</div></Rise>
          <Rise at={110}><div style={{ fontSize: 24, color: C.ink2, marginTop: 6 }}>Sizer · FleetScope · Path Doctor · Infrascry · Deploy</div></Rise>
        </div>
      </Row>
    </Pad>
  </Scene>
);

// ---- proof --------------------------------------------------------------------------------------------------------

export const PProof: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.good} at={2}>Shipped, tested, open</Kicker>
      <Title at={8} size={64}>Built in the open, release after release.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 24, marginTop: 48 }}>
        <Stat at={22} value="8" label="tools, one CLI" color={C.plan} width={400} />
        <Stat at={28} value="185" label="commands" color={C.verify} width={400} />
        <Stat at={34} value="1,100+" label="automated tests" color={C.good} width={400} />
        <Stat at={40} value="9" label="releases since Nov 20, 2026" color={C.account} width={400} />
        <Stat at={46} value="552" label="machines of a real cluster in the demo" color={C.neo} width={400} />
        <Stat at={52} value="52" label="MCP tools" color={C.plan} width={400} />
        <Stat at={58} value="6" label="accelerator families: NVIDIA, AMD, TPU, Gaudi, Trainium, SambaNova" color={C.verify} width={400} />
        <Stat at={64} value="Apache-2.0" label="open source" color={C.good} width={400} />
      </div>
    </Pad>
    <Source at={80}>From the repository on Dec 12, 2026: the test files, CHANGELOG.md (0.1.0 on Nov 20 to 0.7.0 on Dec 8), gpu-health's vendor profiles.</Source>
  </Scene>
);

// ---- investors: why it wins ---------------------------------------------------------------------------------------

export const PMoat: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.verify} at={2}>Why it wins</Kicker>
      <Title at={8} size={64}>The layer between every vendor's tools.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 26, marginTop: 50 }}>
        <Pain at={26} color={C.plan} head="Reads everything, replaces nothing" big body="adopted without a migration: it starts from the exporters, gateways and schedulers already running" />
        <Pain at={40} color={C.verify} head="One identity across vendors and sites" big body="the join each vendor's own tool leaves out: GPU, pod, pool, tenant, request, dollar" />
        <Pain at={54} color={C.account} head="Agent-native, with a person in charge" big body="MCP tools and Agent Skills that read, simulate and plan; people approve every change" />
        <Pain at={68} color={C.good} head="Open and vendor-neutral" big body="Apache-2.0; NVIDIA, AMD and TPU, clouds, neoclouds and on-prem in one model" />
      </div>
    </Pad>
  </Scene>
);

// ---- leaders: the value -------------------------------------------------------------------------------------------

export const PValue: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.account} at={2}>What it finds</Kicker>
      <Title at={8} size={64}>Waste, found and priced, with the fix attached.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 26, marginTop: 50 }}>
        <Stat at={24} value="20%" label="of a week's GPU-hours in training attempts that failed or restarted" color={C.bad} width={820} />
        <Stat at={36} value="$6,914 a week" label="from capping one team's retry storms, queued for approval" color={C.account} width={820} />
        <Stat at={48} value="5,643 GPU-h/wk" label="upper bound from draining and testing 10 flaky nodes" color={C.neo} width={820} />
        <Stat at={60} value="−22%" label="agent cost from capping tool output, about $498 a month" color={C.good} width={820} />
      </div>
    </Pad>
    <Source at={70}>A real week of Microsoft's Philly GPU cluster (`aiinfra demo`) · −22%: `aiinfra suggest --demo` (synthetic agent workload)</Source>
  </Scene>
);

// ---- just landed --------------------------------------------------------------------------------------------------

const NEXT: { head: string; body: string; color: string }[] = [
  { head: 'Intelligence Studio', body: 'Home, a fleet map and Investigate on one page, every number linked to the query behind it', color: C.plan },
  { head: 'Air-gapped installs', body: 'a mirror script, private-registry chart values and a one-page security review sheet', color: C.account },
];
export const PNext: React.FC = () => (
  <Scene>
    <Pad>
      <Kicker color={C.good} at={2}>Just landed</Kicker>
      <Title at={8} size={72}>New this week.</Title>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 26, marginTop: 50 }}>
        {NEXT.map((n, i) => (
          <Card key={n.head} at={24 + i * 12} color={n.color} style={{ minHeight: 260, padding: '34px 38px' }}>
            <div style={{ fontSize: 46, fontWeight: 800, color: n.color }}>{n.head}</div>
            <div style={{ fontSize: 32, color: C.ink2, marginTop: 16, lineHeight: 1.35 }}>{n.body}</div>
          </Card>
        ))}
      </div>
    </Pad>
    <Source at={60}>Merged on Dec 12, 2026 (#187, #186), after 0.7.0: on main, not yet in a release.</Source>
  </Scene>
);

// ---- calls to action ----------------------------------------------------------------------------------------------

const End: React.FC<{ kicker: string; color: string; title: React.ReactNode; children?: React.ReactNode }> = ({ kicker, color, title, children }) => {
  const { durationInFrames } = useVideoConfig();
  const f = useCurrentFrame();
  const glow = interpolate(f, [0, durationInFrames], [0.2, 0.5]);
  return (
    <Scene>
      <AbsoluteFill style={{ background: `radial-gradient(circle at 50% 55%, ${color}${Math.round(glow * 64).toString(16).padStart(2, '0')}, transparent 60%)` }} />
      <Pad style={{ alignItems: 'center', textAlign: 'center' }}>
        <Kicker color={color} at={2}>{kicker}</Kicker>
        <Title at={8} size={86}>{title}</Title>
        {children}
        <Rise at={60}><div style={{ marginTop: 50, fontSize: 34, fontFamily: MONO, color: C.ink2 }}>{REPO}</div></Rise>
        <Rise at={70}><div style={{ marginTop: 14, fontSize: 26, color: C.muted }}>Open source · Apache-2.0</div></Rise>
      </Pad>
    </Scene>
  );
};

export const PCtaInfra: React.FC = () => (
  <End kicker="Try it in a minute" color={C.plan} title="Start on your own data.">
    <div style={{ marginTop: 40, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
      <Cmd at={24} size={32}>npx aiinfra-tools demo</Cmd>
      <Cmd at={34} size={32}>npx aiinfra-tools assess ~/.claude/projects</Cmd>
    </div>
  </End>
);

export const PCtaLead: React.FC = () => (
  <End kicker="Start with a pilot" color={C.account} title={<>Read-only. Your data. <span style={{ color: C.account }}>Nothing to replace.</span></>}>
    <Rise at={26}><div style={{ marginTop: 34, fontSize: 36, color: C.ink2, lineHeight: 1.35, maxWidth: 1400 }}>Two sites, your own telemetry, and nothing changes without your approval. The two-site pilot plan is in the repository.</div></Rise>
  </End>
);

export const PCtaInvest: React.FC = () => (
  <End kicker="AIInfraTools" color={C.verify} title={<>The open operations layer <span style={{ color: C.verify }}>for AI inference.</span></>}>
    <Rise at={26}><div style={{ marginTop: 34, fontSize: 40, fontWeight: 700 }}>Let's talk.</div></Rise>
  </End>
);

