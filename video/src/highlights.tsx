// "What's new in 0.5.1": a 56-second cut about suggestions and where they show up.
//   00–04 Hook · 04–11 What it is, built on your stack · 11–17 Assess · 17–24.5 Suggest · 24.5–31.5 Where you work
//   31.5–38.5 Dry run and gates · 38.5–44.5 In the pages · 44.5–50.5 Stays current · 50.5–56.5 Deploy anywhere, call to action
// Every figure comes from running the tools in this repository at v0.5.1. The workload figures are the synthetic demo
// (`aiinfra assess --demo`, `aiinfra suggest --demo`), and a line on screen says so. The status line comes from the
// Claude Code demo transcript, the prompt-lint line from a sample template, and the screenshots from the tools' own
// pages (scripts/screenshots.py). Each scene lays out for landscape (1920×1080) or portrait (1080×1350).
import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { Browser, Chip, Count, Kicker, prog, Rise, Scene, Source, Terminal, Title, usePortrait } from './components';
import { C, MONO } from './theme';

const Pad: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => {
  const P = usePortrait();
  return <AbsoluteFill style={{ padding: P ? '90px 70px 120px' : '90px 120px 120px', justifyContent: 'center', ...style }}>{children}</AbsoluteFill>;
};

/** A status bar like Claude Code's, with the session's cache numbers. */
const StatusLine: React.FC<{ at?: number; size?: number }> = ({ at = 0, size = 34 }) => {
  const parts: [string, string][] = [['cache 88%', C.plan], ['re-sent 145k', C.account], ['tool output +1.0M', C.account], ['~$0.60 avoidable', C.bad]];
  return (
    <Rise at={at}>
      <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 18, padding: '18px 28px', background: '#070b16', border: `1px solid ${C.line}`, borderRadius: 14, fontFamily: MONO, fontSize: size }}>
        {parts.map(([t, c], i) => (
          <React.Fragment key={t}>
            {i > 0 && <span style={{ color: C.muted }}>·</span>}
            <span style={{ color: c }}>{t}</span>
          </React.Fragment>
        ))}
      </div>
    </Rise>
  );
};

// 00–04 · The hook, drawn in full on frame 0 (the thumbnail): the reward first, then the evidence.
export const HHook: React.FC = () => {
  const P = usePortrait();
  const beats: [string, string][] = [['Find the waste.', C.account], ['Identify the fix.', C.plan], ['Validate the impact.', C.good]];
  return (
    <Scene fadeIn={false}>
      <Pad>
        <Kicker color={C.account} at={0}>AIInfraTools 0.5.1</Kicker>
        <Title at={0} size={P ? 76 : 92}>Your AI agents are costing more than they should.</Title>
        <Rise at={0}>
          <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 8 : 34, marginTop: P ? 40 : 46, fontSize: P ? 50 : 56, fontWeight: 800, letterSpacing: -1 }}>
            {beats.map(([t, c]) => <span key={t} style={{ color: c, whiteSpace: 'nowrap' }}>{t}</span>)}
          </div>
        </Rise>
        <div style={{ marginTop: P ? 48 : 56 }}><StatusLine at={0} size={P ? 28 : 32} /></div>
      </Pad>
      <Source at={0}>Claude Code status line from AIInfraTools, on the demo session</Source>
    </Scene>
  );
};

// 04–11 · What it is, and that it sits on top of the stack you already run: the formats it reads (harness-ledger's
// importers, fleetops' adapters, the LiteLLM plugin) and the tools it hands its results to.
export const HIntro: React.FC = () => {
  const P = usePortrait();
  const reads = ['Claude Code', 'Codex', 'OpenTelemetry GenAI', 'OpenInference', 'Langfuse', 'LiteLLM', 'vLLM metrics', 'Prometheus', 'DCGM', 'OpenCost', 'NVSentinel', 'Kubernetes'];
  const hands = ['Grafana', 'Slack · Lark', 'Pull requests', 'Argo Rollouts', 'Flagger', 'KServe'];
  const row = (label: string, items: string[], at: number, color: string) => (
    <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 12 : 22, marginTop: P ? 26 : 28 }}>
      <Rise at={at}><div style={{ width: P ? 'auto' : 230, fontSize: P ? 24 : 26, fontWeight: 700, color: C.muted, letterSpacing: 2, textTransform: 'uppercase' }}>{label}</div></Rise>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, maxWidth: P ? 940 : 1440 }}>
        {items.map((t, i) => <Chip key={t} at={at + 4 + i * 3} color={color} size={P ? 23 : 26}>{t}</Chip>)}
      </div>
    </div>
  );
  return (
    <Scene>
      <Pad>
        <Rise at={2}><div style={{ fontSize: P ? 82 : 96, fontWeight: 800, letterSpacing: -2 }}>AIInfraTools</div></Rise>
        <Rise at={10}><div style={{ fontSize: P ? 40 : 48, fontWeight: 600, color: C.ink2, marginTop: 6, lineHeight: 1.2 }}>The open-source optimization toolkit for AI infrastructure.</div></Rise>
        <Rise at={40}>
          <div style={{ fontSize: P ? 40 : 46, fontWeight: 700, marginTop: P ? 46 : 52, lineHeight: 1.2 }}>
            Built on top of the tools you already run. <span style={{ color: C.plan }}>Not a replacement.</span>
          </div>
        </Rise>
        {row('Reads from', reads, 64, C.verify)}
        {row('Hands off to', hands, 110, C.plan)}
      </Pad>
    </Scene>
  );
};

// 04–10 · Assess: one command over the logs. Figures: `aiinfra assess --demo` and `aiinfra harness-ledger profile --demo`.
export const HAssess: React.FC = () => {
  const P = usePortrait();
  return (
    <Scene>
      <Pad>
        <Kicker color={C.plan}>Assess</Kicker>
        <Title size={P ? 60 : 66}>One command reads your agent logs.</Title>
        <div style={{ marginTop: 40 }}>
          <Terminal at={14} width={P ? 940 : 1680} fontSize={P ? 23 : 29} cps={44} lines={[
            { cmd: 'npx aiinfra-tools assess ~/.claude/projects' },
            { out: '1,879 calls · 660 sessions · input:output 72:1', color: C.ink },
            { out: '81% of input from cache · 94% reachable', color: C.plan },
            { out: '' },
            { out: P ? 'agentic    125:1   82% cached  KV-cache bound' : 'agentic     125:1    82% from cache    KV-cache bound', color: C.ink2 },
            { out: P ? 'realtime   9.8:1   11% cached  prefill bound' : 'realtime    9.8:1    11% from cache    prefill bound', color: C.ink2 },
            { out: P ? 'reasoning  1:2.2               decode bound' : 'reasoning   1:2.2                      decode bound', color: C.ink2 },
            { out: P ? 'batch      12:1    60% cached  move off-peak' : 'batch       12:1     60% from cache    move off-peak', color: C.ink2 },
          ]} />
        </div>
      </Pad>
      <Source at={40}>Synthetic demo workload: aiinfra assess --demo</Source>
    </Scene>
  );
};

/** One suggestion, as `aiinfra suggest` raises it. */
const Suggestion: React.FC<{ at: number; title: string; effect: string; risk: string; from: 'traces' | 'model'; width: number }> = ({ at, title, effect, risk, from, width }) => {
  const P = usePortrait();
  return (
    <Rise at={at} style={{ width }}>
      <div style={{ background: C.panel, border: `1px solid ${C.line}`, borderLeft: `6px solid ${C.account}`, borderRadius: 16, padding: P ? '20px 24px' : '22px 30px', display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 10 : 30 }}>
        <div style={{ flex: 1, fontSize: P ? 30 : 34, fontWeight: 600, lineHeight: 1.25 }}>{title}</div>
        <div style={{ fontSize: P ? 34 : 40, fontWeight: 800, color: C.good, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{effect}</div>
        <div style={{ display: 'flex', gap: 10 }}>
          <span style={{ fontSize: 20, padding: '6px 14px', borderRadius: 999, border: `1px solid ${risk === 'none' ? C.good : C.account}`, color: risk === 'none' ? C.good : C.account, whiteSpace: 'nowrap' }}>{risk === 'none' ? 'no quality risk' : 'check answers'}</span>
          <span style={{ fontSize: 20, padding: '6px 14px', borderRadius: 999, border: `1px solid ${C.line}`, color: C.ink2, whiteSpace: 'nowrap' }}>{from === 'traces' ? 'counted from your traces' : 'modelled'}</span>
        </div>
      </div>
    </Rise>
  );
};

// 10–18 · Suggest. Figures: `aiinfra suggest --demo --no-state` (v0.5.1; the same in 0.5.0).
export const HSuggest: React.FC = () => {
  const P = usePortrait();
  const w = P ? 940 : 1680;
  return (
    <Scene>
      <Pad>
        <Kicker color={C.account}>Suggest</Kicker>
        <Title size={P ? 60 : 66}>The changes worth making. Each raised once.</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, marginTop: 40 }}>
          <Suggestion at={20} width={w} title="Cap tool results at ~1,500 tokens" effect="−22% cost" risk="quality" from="traces" />
          <Suggestion at={38} width={w} title="Keep the prompt prefix byte-identical" effect="−21% cost" risk="none" from="traces" />
          <Suggestion at={56} width={w} title="Compact long contexts after a pause" effect="−18% TTFT" risk="quality" from="model" />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 34 }}>
          <Chip at={90} color={C.verify} size={P ? 24 : 26}>accept · dismiss · snooze</Chip>
          <Chip at={100} color={C.verify} size={P ? 24 : 26}>raised again only if it grows</Chip>
          <Chip at={110} color={C.verify} size={P ? 24 : 26}>a dry-run command with each</Chip>
        </div>
      </Pad>
      <Source at={30}>Synthetic demo workload: aiinfra suggest --demo · savings about $498 and $483 a month there</Source>
    </Scene>
  );
};

/** A small surface where a suggestion appears. */
const Surface: React.FC<{ at: number; name: string; color: string; children: React.ReactNode; width: number; height: number }> = ({ at, name, color, children, width, height }) => {
  const f = useCurrentFrame();
  const p = prog(f, at, 16);
  return (
    <div style={{ width, height, opacity: p, transform: `scale(${0.94 + 0.06 * p})`, background: C.panel, border: `1px solid ${C.line}`, borderTop: `5px solid ${color}`, borderRadius: 16, padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12, overflow: 'hidden' }}>
      <div style={{ fontSize: 22, fontWeight: 700, color, letterSpacing: 1, textTransform: 'uppercase' }}>{name}</div>
      <div style={{ fontSize: 22, lineHeight: 1.4, color: C.ink2 }}>{children}</div>
    </div>
  );
};
const Mono: React.FC<{ children: React.ReactNode; color?: string }> = ({ children, color = C.ink }) => <span style={{ fontFamily: MONO, fontSize: 20, color }}>{children}</span>;

// 18–26 · Where you work. The status line and the prompt-lint line are the tools' real output; the others show what
// each sink writes (docs/SUGGEST.md), not a screenshot of the product it writes to.
export const HWhere: React.FC = () => {
  const P = usePortrait();
  const cols = P ? 2 : 3, w = P ? 460 : 540, h = P ? 250 : 250;
  const tiles: { name: string; color: string; body: React.ReactNode }[] = [
    { name: 'Claude Code', color: C.plan, body: <><Mono color={C.plan}>cache 88% · re-sent 145k</Mono><br />Last session: re-sent after a cache miss; Read output over 20k tokens.</> },
    { name: 'Pull request', color: C.verify, body: <><Mono color={C.account}>{'{current_date}'} at 0%</Mono><br />5,951 tokens re-prefilled per call. Move it to the end.</> },
    { name: 'LiteLLM gateway', color: C.neo, body: <><Mono color={C.neo}>prefix_breaks_total</Mono><br /><Mono color={C.ink2}>{'{cause="system-dynamic"}'}</Mono><br />live, per request</> },
    { name: 'Grafana', color: C.good, body: <>Optimization suggestions<br /><Mono color={C.ink2}>harness · tool-output-cap · −22%</Mono><br /><Mono color={C.ink2}>prompt · prompt-layout · −21%</Mono></> },
    { name: 'Slack · Lark', color: C.account, body: <><b style={{ color: C.ink }}>3 new suggestions</b><br />each with its dry-run command and a link to your dashboard</> },
    { name: 'Langfuse', color: C.bad, body: <>A comment on the sessions it's about: <Mono color={C.ink2}>coding-agent/code-26</Mono></> },
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Where you already work</Kicker>
        <Title size={P ? 58 : 64}>Suggestions show up where your team looks.</Title>
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 22, marginTop: 38 }}>
          {tiles.map((t, i) => <Surface key={t.name} at={18 + i * 12} name={t.name} color={t.color} width={w} height={h}>{t.body}</Surface>)}
        </div>
      </Pad>
    </Scene>
  );
};

// 26–33 · Dry run and gates. Figures: `aiinfra assess --demo` (hosted API) and `aiinfra advise --demo --self-host --goal tpot`.
export const HAdvise: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const layers = ['prompt', 'cache', 'harness', 'context', 'agent', 'model', 'serving', 'GPU', 'scheduling'];
  const lit = Math.floor(interpolate(f, [16, 70], [0, layers.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const stat = (at: number, v: string, l: string, c: string) => (
    <Rise at={at} style={{ flex: 1 }}>
      <div style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 16, padding: '20px 24px' }}>
        <div style={{ fontSize: P ? 44 : 52, fontWeight: 800, color: c, letterSpacing: -1, whiteSpace: 'nowrap' }}>{v}</div>
        <div style={{ fontSize: P ? 21 : 23, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{l}</div>
      </div>
    </Rise>
  );
  return (
    <Scene>
      <Pad>
        <Kicker color={C.verify}>Dry run, then gate</Kicker>
        <Title size={P ? 56 : 62}>Every layer in one menu. Dry-run it before it ships.</Title>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 30 }}>
          {layers.map((l, i) => (
            <div key={l} style={{ padding: '8px 18px', borderRadius: 999, fontSize: P ? 22 : 24, fontWeight: 600, border: `2px solid ${i < lit ? C.verify : C.line}`, color: i < lit ? C.ink : C.muted, background: i < lit ? `${C.verify}22` : 'transparent' }}>{l}</div>
          ))}
        </div>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: 20, marginTop: 30 }}>
          {stat(60, '709 → 429 ms', 'TTFT, five changes combined (−39%)', C.good)}
          {stat(74, '−41%', 'cost, the best combination', C.good)}
          {stat(88, '−58% TPOT', 'speculative decoding, self-hosted (modelled)', C.plan)}
        </div>
        <div style={{ marginTop: 28 }}>
          <Terminal at={104} width={P ? 940 : 1680} fontSize={P ? 20 : 26} cps={60} lines={[
            { cmd: P ? 'aiinfra advise --apply prompt-layout --fail-if "ttft>+5%"' : 'aiinfra advise traces/ --goal ttft --apply prompt-layout --fail-if "ttft>+5%"' },
            { out: 'Gate: pass · then aiinfra quality: no drop in tasks solved', color: C.good },
          ]} />
        </div>
      </Pad>
      <Source at={60}>Synthetic demo workload · self-hosted: DeepSeek-V3 on H200, 3 drafted tokens at 70% acceptance assumed</Source>
    </Scene>
  );
};

// 33–39 · In the pages: the Inference Sizer's "What would change this" card (Llama 3.3 70B on B200) and FleetScope's
// "What to try" beside its first bottleneck (the "Hybrid chat burst" template), cropped to the cards so they read.
export const HPages: React.FC = () => {
  const P = usePortrait();
  const w = P ? 940 : 1180;
  const row = (at: number, src: string, url: string, aspect: number, head: string, body: string) => (
    <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', alignItems: P ? 'flex-start' : 'center', gap: P ? 14 : 40 }}>
      <Browser src={src} url={url} at={at} width={w} aspect={aspect} zoomFrom={1} zoomTo={1.03} origin="50% 50%" />
      <Rise at={at + 14}>
        <div style={{ maxWidth: P ? 940 : 420 }}>
          <div style={{ fontSize: P ? 28 : 34, fontWeight: 700, color: C.ink }}>{head}</div>
          <div style={{ fontSize: P ? 23 : 26, color: C.ink2, marginTop: 6, lineHeight: 1.35 }}>{body}</div>
        </div>
      </Rise>
    </div>
  );
  return (
    <Scene>
      <Pad style={{ justifyContent: 'flex-start', paddingTop: 80 }}>
        <Kicker color={C.plan}>In the pages</Kicker>
        <Title size={P ? 54 : 60}>Beside every answer: what would change it.</Title>
        <div style={{ display: 'flex', flexDirection: 'column', gap: P ? 30 : 36, marginTop: P ? 34 : 38 }}>
          {row(14, 'sizer-suggest-card.jpg', 'Inference Sizer', 337 / 1192, 'Inference Sizer', 'FP4, speculative decoding or prefix caching: 24 → 16 GPUs')}
          {row(44, 'fleetscope-try-card.jpg', 'FleetScope', 212 / 1040, 'FleetScope', 'One-click what-ifs beside the first bottleneck')}
        </div>
      </Pad>
    </Scene>
  );
};

// 44.5–50.5 · Stays current: what keeps the figures true after release. The weekly workflows refresh.yml (prices from
// LiteLLM's list into harness-ledger/src/prices.json, 7 → 81 models; the catalog against Hugging Face config.json, 25
// models), formats.yml (the upstream formats the tools read) and aws-emulator.yml (the AWS paths against AWS Emulator).
export const HCurrent: React.FC = () => {
  const P = usePortrait();
  const cards: [string, string, string][] = [
    ['Prices', 'A pull request when a price changes or a new model appears', C.account],
    ['Model catalog', '25 models checked against their Hugging Face config.json; an issue lists drift and new releases', C.plan],
    ['Formats', 'vLLM, OpenTelemetry, OpenCost, NVSentinel, KServe… an issue when an upstream format moves', C.verify],
    ['AWS', 'Deploy paths and Capacity Block lookups run against AWS Emulator, no account needed', C.neo],
  ];
  return (
    <Scene>
      <Pad>
        <Kicker color={C.good}>Stays current</Kicker>
        <Title size={P ? 58 : 64}>Checked every week, so the numbers stay true.</Title>
        <div style={{ display: 'flex', flexDirection: P ? 'column' : 'row', gap: P ? 24 : 44, marginTop: P ? 34 : 44, alignItems: P ? 'stretch' : 'center' }}>
          <Rise at={14}>
            <div style={{ width: P ? 'auto' : 400 }}>
              <div style={{ fontSize: P ? 96 : 120, fontWeight: 800, color: C.good, letterSpacing: -3, lineHeight: 1 }}>7 → <Count to={81} at={20} dur={36} /></div>
              <div style={{ fontSize: P ? 28 : 30, color: C.ink2, marginTop: 10 }}>models priced, from LiteLLM's price list</div>
            </div>
          </Rise>
          <div style={{ display: 'grid', gridTemplateColumns: P ? '1fr' : 'repeat(2, 1fr)', gap: 18, flex: 1 }}>
            {cards.map(([h, b, c], i) => (
              <Rise key={h} at={40 + i * 12}>
                <div style={{ background: C.panel, border: `1px solid ${C.line}`, borderLeft: `6px solid ${c}`, borderRadius: 14, padding: P ? '16px 20px' : '20px 24px', height: '100%' }}>
                  <div style={{ fontSize: P ? 26 : 28, fontWeight: 700 }}>Weekly: {h}</div>
                  <div style={{ fontSize: P ? 21 : 23, color: C.ink2, marginTop: 6, lineHeight: 1.35 }}>{b}</div>
                </div>
              </Rise>
            ))}
          </div>
        </div>
      </Pad>
    </Scene>
  );
};

// 39–45 · Deploy anywhere, and the call to action.
export const HCTA: React.FC = () => {
  const P = usePortrait();
  const f = useCurrentFrame();
  const glow = interpolate(f, [70, 100], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const targets = ['Google Cloud', 'AWS', 'Azure', 'Neocloud', 'On-prem', 'Hybrid', 'Your laptop'];
  return (
    <Scene fade={14}>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: P ? '0 60px' : '0 120px' }}>
        <Rise at={4}><div style={{ fontSize: P ? 64 : 72, fontWeight: 800, letterSpacing: -1.5 }}>Open source. <span style={{ color: C.plan }}>Deploy anywhere.</span></div></Rise>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 14, marginTop: 34, maxWidth: P ? 960 : 1500 }}>
          {targets.map((t, i) => <Chip key={t} at={16 + i * 5} color={C.plan} size={P ? 26 : 28}>{t}</Chip>)}
        </div>
        <div style={{ marginTop: 44, textAlign: 'left' }}>
          <Terminal at={52} width={P ? 940 : 1120} fontSize={P ? 30 : 40} cps={40} lines={[{ cmd: 'npx aiinfra-tools suggest --demo' }]} />
        </div>
        <Rise at={80}>
          <div style={{ fontSize: P ? 34 : 44, fontWeight: 700, marginTop: 40, fontFamily: MONO, lineHeight: 1.35, textShadow: `0 0 ${24 * glow}px ${C.plan}88` }}>
            github.com/{P ? <br /> : null}<span style={{ color: C.plan }}>hardikashah-eng/AIInfraTools</span>
          </div>
        </Rise>
        <Rise at={92}><div style={{ fontSize: 26, color: C.muted, marginTop: 18 }}>Apache-2.0 · v0.5.1 · Getting started in ten minutes: docs/GETTING-STARTED.md</div></Rise>
      </AbsoluteFill>
    </Scene>
  );
};
