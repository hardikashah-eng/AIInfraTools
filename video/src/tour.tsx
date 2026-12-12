// The how-to tour (about 3:30): how to use the Intelligence Studio, step by step, then one task per tool, step by step:
// numbered steps on the left, the page or terminal doing each step on the right (src/tour-index.mjs has the order).
// The Studio and the browser tools are their real pages (scripts/screenshots.py --tour and --pitch, and the Sizer and
// FleetScope screenshots), with a cursor, clicks and highlights at the elements' real positions. Terminal output is the
// real output of each command on the bundled data, trimmed to its first lines; the agent turn in HAgents is
// illustrative, with the demo fleet's real answer. A line on screen says which data is synthetic.
import React from 'react';
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { Chip, Kicker, prog, Rise, Scene, Source, Title } from './components';
import { C, MONO } from './theme';

const IMG_W = 1600, IMG_H = 900; // the screenshots' size

// ---- a page with a camera, a cursor, clicks and highlights, in the screenshot's own pixels ------------------------

type Key = { f: number; x: number; y: number; z?: number };
type Box = { from: number; to?: number; x: number; y: number; w: number; h: number; color?: string };
const lerpKeys = (f: number, keys: Key[], k: 'x' | 'y' | 'z', def: number) => {
  if (!keys.length) return def;
  const fs = keys.map(q => q.f), vs = keys.map(q => (q[k] ?? def) as number);
  if (keys.length === 1) return vs[0];
  return interpolate(f, fs, vs, { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: t => 1 - Math.pow(1 - t, 3) });
};
const Cursor: React.FC<{ x: number; y: number; s: number }> = ({ x, y, s }) => (
  <svg width={34 / s} height={40 / s} viewBox="0 0 34 40" style={{ position: 'absolute', left: x, top: y, filter: 'drop-shadow(0 3px 6px rgba(0,0,0,.45))' }}>
    <path d="M2 2 L2 32 L10 25 L16 38 L22 35 L16 22 L27 22 Z" fill="#111" stroke="#fff" strokeWidth={2.2} strokeLinejoin="round" />
  </svg>
);
export const Screen: React.FC<{
  src: string; url: string; width: number; at?: number;
  cam?: Key[]; cursor?: Key[]; clicks?: number[]; boxes?: Box[]; fadeTo?: { src: string; at: number };
}> = ({ src, url, width, at = 0, cam = [], cursor = [], clicks = [], boxes = [], fadeTo }) => {
  const f = useCurrentFrame();
  const s = width / IMG_W, h = IMG_H * s;
  const p = prog(f, at, 18);
  // camera: zoom z about the focus point (x, y) in screenshot pixels, clamped so the page fills the frame
  const z = lerpKeys(f, cam, 'z', 1), cx = lerpKeys(f, cam, 'x', IMG_W / 2), cy = lerpKeys(f, cam, 'y', IMG_H / 2);
  const tx = Math.min(0, Math.max(IMG_W - IMG_W * z, IMG_W / 2 - cx * z)), ty = Math.min(0, Math.max(IMG_H - IMG_H * z, IMG_H / 2 - cy * z));
  const curX = lerpKeys(f, cursor, 'x', -100), curY = lerpKeys(f, cursor, 'y', -100);
  const show = cursor.length > 0 && f >= cursor[0].f;
  return (
    <div style={{ opacity: p, transform: `translateY(${(1 - p) * 30}px)`, width, borderRadius: 16, overflow: 'hidden', border: `1px solid ${C.line}`, boxShadow: '0 30px 80px rgba(0,0,0,.5)', background: C.panel }}>
      <div style={{ height: 44, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', background: C.panel2, borderBottom: `1px solid ${C.line}` }}>
        {['#f0615a', '#e8b04a', '#3ccf8e'].map(c => <div key={c} style={{ width: 13, height: 13, borderRadius: 7, background: c, opacity: 0.8 }} />)}
        <div style={{ marginLeft: 14, fontFamily: MONO, fontSize: 17, color: C.muted }}>{url}</div>
      </div>
      <div style={{ width, height: h, overflow: 'hidden', position: 'relative' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, width: IMG_W, height: IMG_H, transformOrigin: '0 0', transform: `scale(${s}) translate(${tx}px, ${ty}px) scale(${z})` }}>
          <Img src={staticFile(src)} style={{ position: 'absolute', width: IMG_W, height: IMG_H }} />
          {fadeTo && <Img src={staticFile(fadeTo.src)} style={{ position: 'absolute', width: IMG_W, height: IMG_H, opacity: prog(f, fadeTo.at, 10) }} />}
          {boxes.map((b, i) => {
            const o = Math.min(prog(f, b.from, 10), b.to === undefined ? 1 : 1 - prog(f, b.to, 10));
            return o > 0 ? <div key={i} style={{ position: 'absolute', left: b.x - 6, top: b.y - 6, width: b.w + 12, height: b.h + 12, borderRadius: 10, border: `4px solid ${b.color ?? C.account}`, boxShadow: `0 0 0 9999px rgba(11,17,32,${0.35 * o})`, opacity: o }} /> : null;
          })}
          {clicks.map(c => {
            const t = f - c;
            if (t < 0 || t > 18) return null;
            const r = 10 + t * 2.4;
            return <div key={c} style={{ position: 'absolute', left: curX - r, top: curY - r, width: r * 2, height: r * 2, borderRadius: '50%', border: `3px solid ${C.verify}`, opacity: 1 - t / 18 }} />;
          })}
          {show && <Cursor x={curX} y={curY} s={s * z} />}
        </div>
      </div>
    </div>
  );
};

// a caption that steps through lines: [frame, text] pairs, each replacing the last
const Steps: React.FC<{ steps: [number, React.ReactNode][]; size?: number }> = ({ steps, size = 34 }) => {
  const f = useCurrentFrame();
  const cur = [...steps].reverse().find(([at]) => f >= at);
  if (!cur) return null;
  const p = prog(f, cur[0], 12);
  return <div key={cur[0]} style={{ opacity: p, transform: `translateY(${(1 - p) * 10}px)`, fontSize: size, fontWeight: 600, color: C.ink, lineHeight: 1.25 }}>{cur[1]}</div>;
};

const Chapter: React.FC<{ n: string; color: string }> = ({ n, color }) => (
  <div style={{ position: 'absolute', right: 120, top: 70, fontSize: 22, fontWeight: 700, letterSpacing: 2, color, textTransform: 'uppercase', opacity: prog(useCurrentFrame(), 4) }}>{n}</div>
);

const StudioScene: React.FC<{ chapter: string; steps: [number, React.ReactNode][]; children: React.ReactNode; source?: string }> = ({ chapter, steps, children, source }) => (
  <Scene>
    <AbsoluteFill style={{ padding: '56px 120px 0', alignItems: 'center' }}>
      <div style={{ width: SW, height: 100 }}>
        <Kicker color={C.plan} at={0}>How to · Intelligence Studio · {chapter}</Kicker>
        <div style={{ marginTop: 14 }}><Steps steps={steps} /></div>
      </div>
      <div style={{ marginTop: 20 }}>{children}</div>
    </AbsoluteFill>
    {source && <Source at={20}>{source}</Source>}
  </Scene>
);
const SW = 1320; // the Studio's on-screen width

// ---- intro ----------------------------------------------------------------------------------------------------------

const CHAPTERS = ['Intelligence Studio', 'Inference Sizer', 'FleetScope', 'Hybrid Path Doctor', 'gpu-health', 'fleetops', 'inference-ops', 'gpu-ledger', 'harness-ledger', 'Deploy', 'Agents'];
export const TIntro: React.FC = () => (
  <Scene fadeIn={false}>
    <AbsoluteFill style={{ padding: '80px 120px', justifyContent: 'center' }}>
      <Kicker color={C.plan} at={0}>AIInfraTools · how-to</Kicker>
      <Title at={0} size={96}>How to run your AI fleet with AIInfraTools.</Title>
      <Rise at={0}><div style={{ fontSize: 40, color: C.ink2, marginTop: 20 }}>The Intelligence Studio first, then one task per tool, step by step.</div></Rise>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 50, maxWidth: 1600 }}>
        {CHAPTERS.map((c, i) => <Chip key={c} at={i === 0 ? 0 : 20 + i * 5} color={i === 0 ? C.plan : C.verify} size={28}>{c}</Chip>)}
      </div>
    </AbsoluteFill>
  </Scene>
);

// ---- the Studio walkthrough ---------------------------------------------------------------------------------------

export const TStudioHome: React.FC = () => (
  <StudioScene chapter="Home" source="The Studio's demo mode: a synthetic two-site fleet, bundled in the page. Read-only, nothing sent anywhere."
    steps={[[0, 'Step 1 · Open the Studio: what needs a person, where, and why.'], [70, 'Six tiles: findings, GPU faults, pools over TTFT, spend, failed jobs, accelerators.'], [170, 'Top actions, the most severe first, each with the move to make.'], [260, 'Step 2 · Click the evidence behind the first action.']]}>
    <Screen src="studio-home.jpg" url="Intelligence Studio · Home" width={SW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 60, x: 800, y: 450, z: 1 }, { f: 90, x: 800, y: 190, z: 1.25 }, { f: 160, x: 800, y: 190, z: 1.25 }, { f: 190, x: 800, y: 360, z: 1.35 }, { f: 300, x: 760, y: 370, z: 1.5 }]}
      cursor={[{ f: 40, x: 1100, y: 600 }, { f: 90, x: 320, y: 190 }, { f: 150, x: 1250, y: 190 }, { f: 200, x: 600, y: 330 }, { f: 270, x: 668, y: 376 }]}
      clicks={[285]}
      boxes={[{ from: 90, to: 165, x: 234, y: 120, w: 1132, h: 133, color: C.verify }, { from: 190, x: 234, y: 307, w: 1132, h: 90, color: C.bad }, { from: 265, x: 628, y: 369, w: 116, h: 14, color: C.account }]} />
  </StudioScene>
);

export const TStudioEvidence: React.FC = () => (
  <StudioScene chapter="the evidence" source="Infrascry, opened from the Studio's link: the saved query gpu_blast_radius on sd-gpu-01, GPU 0."
    steps={[[0, 'The evidence opens as a query you can read and rerun.'], [90, 'Step 3 · Read the faults on that GPU, and every pod and job holding it then.'], [190, 'Observed, inferred or unknown: it never guesses.']]}>
    <Screen src="studio-evidence.jpg" url="Infrascry · gpu_blast_radius" width={SW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 40, x: 800, y: 450, z: 1 }, { f: 90, x: 160, y: 300, z: 1.45 }, { f: 150, x: 160, y: 300, z: 1.45 }, { f: 190, x: 960, y: 760, z: 1.5 }, { f: 270, x: 1000, y: 760, z: 1.55 }]}
      boxes={[{ from: 90, to: 170, x: 14, y: 165, w: 300, h: 330, color: C.verify }, { from: 190, x: 330, y: 700, w: 1255, h: 130, color: C.account }]} />
  </StudioScene>
);

export const TStudioFleet: React.FC = () => (
  <StudioScene chapter="Fleet map"
    steps={[[0, 'Step 4 · Open the Fleet map: sites, nodes, every accelerator of any vendor.'], [80, 'Coloured by hard faults and by temperature.'], [150, 'A faulting node with no inventory record is shown, not dropped.']]}>
    <Screen src="studio-fleet.jpg" url="Intelligence Studio · Fleet map" width={SW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 60, x: 800, y: 450, z: 1 }, { f: 100, x: 520, y: 420, z: 1.6 }, { f: 240, x: 520, y: 440, z: 1.65 }]}
      cursor={[{ f: 10, x: 400, y: 300 }, { f: 35, x: 140, y: 78 }, { f: 90, x: 400, y: 420 }, { f: 160, x: 400, y: 570 }]}
      clicks={[40]}
      boxes={[{ from: 80, to: 150, x: 234, y: 358, w: 276, h: 110, color: C.bad }, { from: 150, x: 234, y: 515, w: 276, h: 112, color: C.bad }]} />
  </StudioScene>
);

export const TStudioAsk: React.FC = () => (
  <StudioScene chapter="Investigate" source="Plain English is answered by rules, with no model and no network. An optional model can write the query instead; it never sees records."
    steps={[[0, 'Step 5 · In Investigate, ask a question in plain English.'], [110, 'It writes the queries, runs them and answers from the results.'], [230, 'Degraded windows, and what moved with them. Correlation, and it says so.'], [320, 'Step 6 · Check the chart and the queries it ran, then reuse them.']]}>
    <Screen src="studio-investigate.jpg" url="Intelligence Studio · Investigate" width={SW}
      fadeTo={{ src: 'studio-investigate-typed.jpg', at: 30 }}
      cam={[{ f: 0, x: 800, y: 300, z: 1.2 }, { f: 90, x: 800, y: 200, z: 1.2 }]}
      cursor={[{ f: 10, x: 600, y: 300 }, { f: 25, x: 500, y: 141 }, { f: 60, x: 900, y: 160 }, { f: 85, x: 1300, y: 141 }]}
      clicks={[25, 92]}
      boxes={[{ from: 28, to: 100, x: 234, y: 120, w: 991, h: 41, color: C.verify }]} />
    <AnswerOverlay />
  </StudioScene>
);
// after the click, the answer page slides over the Studio
const AnswerOverlay: React.FC = () => {
  const f = useCurrentFrame();
  const p = prog(f, 104, 16);
  if (p <= 0) return null;
  return (
    <div style={{ position: 'absolute', left: (1920 - SW) / 2, top: 176, opacity: p }}>
      <Screen src="studio-answer.jpg" url="Infrascry · When did TTFT degrade, and was it concurrency or context length?" width={SW}
        fadeTo={{ src: 'studio-answer2.jpg', at: 300 }}
        cam={[{ f: 104, x: 800, y: 450, z: 1 }, { f: 140, x: 800, y: 450, z: 1 }, { f: 180, x: 930, y: 660, z: 1.3 }, { f: 290, x: 930, y: 690, z: 1.33 }, { f: 300, x: 960, y: 450, z: 1.3 }, { f: 390, x: 900, y: 430, z: 1.35 }]}
        boxes={[{ from: 180, to: 290, x: 335, y: 545, w: 1255, h: 230, color: C.account }, { from: 315, x: 335, y: 295, w: 1130, h: 300, color: C.verify }]} />
    </div>
  );
};

// ---- how-to chapters: one task per tool, step by step --------------------------------------------------------------

type HowStep = { at: number; title: string; detail?: string };
const StepList: React.FC<{ steps: HowStep[]; color: string }> = ({ steps, color }) => {
  const f = useCurrentFrame();
  const cur = steps.reduce((k, s, i) => (f >= s.at ? i : k), -1);
  return (
    <div style={{ marginTop: 34 }}>
      {steps.map((s, i) => {
        const state = i < cur ? 'done' : i === cur ? 'now' : 'next';
        const p = prog(f, s.at, 12);
        return (
          <div key={i} style={{ display: 'flex', gap: 18, marginTop: 22, opacity: state === 'next' ? 0.35 : state === 'done' ? 0.6 : 1, transform: `translateX(${state === 'now' ? 8 * p : 0}px)` }}>
            <div style={{ width: 46, height: 46, borderRadius: 23, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 24, fontWeight: 800,
              background: state === 'now' ? color : 'transparent', color: state === 'now' ? C.bg : color, border: `3px solid ${color}` }}>{state === 'done' ? '✓' : i + 1}</div>
            <div>
              <div style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.2, color: C.ink }}>{s.title}</div>
              {s.detail && <div style={{ fontSize: 22, color: C.ink2, marginTop: 6, lineHeight: 1.3, fontFamily: s.detail.startsWith('$') ? MONO : undefined }}>{s.detail}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
};

const HowTo: React.FC<{ n: string; tool: string; goal: string; color: string; steps: HowStep[]; children: React.ReactNode; source?: string }> = ({ n, tool, goal, color, steps, children, source }) => (
  <Scene>
    <Chapter n={n} color={color} />
    <AbsoluteFill style={{ padding: '70px 120px 110px' }}>
      <Kicker color={color} at={0}>How to · {tool}</Kicker>
      <Title at={4} size={58}>{goal}</Title>
      <div style={{ display: 'flex', gap: 50, marginTop: 10, alignItems: 'flex-start' }}>
        <div style={{ width: 560, flexShrink: 0 }}><StepList steps={steps} color={color} /></div>
        <div style={{ flex: 1, marginTop: 40 }}>{children}</div>
      </div>
    </AbsoluteFill>
    {source && <Source at={30}>{source}</Source>}
  </Scene>
);

// A terminal driven by the steps: each block types its command at its frame and then shows its output; earlier blocks
// dim, so the current step's output stands out. Only the last `keep` lines stay on screen.
type Block = { at: number; cmd?: string; out: [string, string?][] };
const StepTerm: React.FC<{ blocks: Block[]; width?: number; keep?: number; fontSize?: number }> = ({ blocks, width = 1060, keep = 15, fontSize = 21 }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const cps = 55;
  const rows: { node: React.ReactNode; key: string }[] = [];
  const shown = blocks.filter(b => f >= b.at);
  shown.forEach((b, bi) => {
    const live = bi === shown.length - 1;
    const dim = live ? 1 : 0.42;
    let outAt = b.at;
    if (b.cmd) {
      const n = Math.max(0, Math.floor(((f - b.at) / fps) * cps));
      const typing = n < b.cmd.length;
      rows.push({ key: `${bi}c`, node: <div style={{ whiteSpace: 'pre', opacity: dim }}><span style={{ color: C.plan }}>$ </span>{b.cmd.slice(0, n)}{typing && Math.floor(f / 12) % 2 === 0 ? <span style={{ background: C.ink2 }}>&nbsp;</span> : null}</div> });
      outAt = b.at + Math.ceil((b.cmd.length / cps) * fps) + 6;
    }
    b.out.forEach(([t, c], i) => {
      const at = outAt + i * 4;
      if (f >= at) rows.push({ key: `${bi}o${i}`, node: <div style={{ whiteSpace: 'pre', color: c ?? C.ink2, opacity: dim * prog(f, at, 6) }}>{t}</div> });
    });
  });
  const visible = rows.slice(-keep);
  return (
    <div style={{ width, background: '#070b16', border: `1px solid ${C.line}`, borderRadius: 16, boxShadow: '0 30px 80px rgba(0,0,0,.5)', overflow: 'hidden' }}>
      <div style={{ height: 40, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', background: C.panel2 }}>
        {['#f0615a', '#e8b04a', '#3ccf8e'].map(c => <div key={c} style={{ width: 12, height: 12, borderRadius: 6, background: c, opacity: 0.8 }} />)}
      </div>
      <div style={{ padding: '22px 28px', fontFamily: MONO, fontSize, lineHeight: 1.55, color: C.ink, height: keep * fontSize * 1.55 + 4, overflow: 'hidden' }}>
        {visible.map(r => <div key={r.key}>{r.node}</div>)}
      </div>
    </div>
  );
};
const TW = 1060; // a how-to page's on-screen width

export const HSizer: React.FC = () => (
  <HowTo n="Plan · 1" tool="Inference Sizer" goal="How to size a model for your latency targets" color={C.plan}
    source="The Sizer's own example, DeepSeek-V4-Pro on B200, then its What fits view. In the browser, or `aiinfra sizer --model … --gpu …`."
    steps={[{ at: 0, title: 'Open the Sizer', detail: 'on the Pages site, or $ aiinfra sizer' }, { at: 60, title: 'Pick the model and the GPU' }, { at: 170, title: 'Enter your traffic', detail: 'sessions at peak, users, requests per day' }, { at: 250, title: 'Read GPUs, nodes and cost', detail: 'and the layout: here prefill and decode split' }, { at: 340, title: 'Check what fits on GPUs you already have' }]}>
    <Screen src="sizer.jpg" url="Inference Sizer" width={TW} fadeTo={{ src: 'sizer-fit.jpg', at: 350 }}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 50, x: 800, y: 450, z: 1 }, { f: 80, x: 200, y: 380, z: 1.6 }, { f: 160, x: 200, y: 400, z: 1.6 }, { f: 190, x: 200, y: 760, z: 1.6 }, { f: 240, x: 200, y: 760, z: 1.6 }, { f: 270, x: 980, y: 290, z: 1.4 }, { f: 330, x: 980, y: 290, z: 1.45 }, { f: 350, x: 800, y: 450, z: 1 }]}
      cursor={[{ f: 40, x: 700, y: 500 }, { f: 85, x: 300, y: 203 }, { f: 130, x: 300, y: 544 }, { f: 200, x: 90, y: 747 }, { f: 280, x: 1000, y: 300 }, { f: 335, x: 1480, y: 42 }]}
      clicks={[95, 140, 205, 345]}
      boxes={[{ from: 80, to: 165, x: 18, y: 187, w: 323, h: 32, color: C.plan }, { from: 125, to: 165, x: 18, y: 528, w: 323, h: 32, color: C.plan }, { from: 185, to: 245, x: 18, y: 695, w: 323, h: 150, color: C.plan }, { from: 265, to: 335, x: 403, y: 258, w: 1154, h: 87, color: C.account }]} />
  </HowTo>
);

export const HFleetScope: React.FC = () => (
  <HowTo n="Plan · 2" tool="FleetScope" goal="How to test a plan before you buy it" color={C.plan}
    source="FleetScope's own template, Hybrid chat burst: a spike outruns a 90-second cold start."
    steps={[{ at: 0, title: 'Pick a template, or load your own graph' }, { at: 90, title: 'Play the traffic', detail: 'replayed on on-prem and neocloud pools' }, { at: 170, title: 'Read the first breach, and what to try' }, { at: 270, title: 'See where it broke' }, { at: 350, title: 'Ask a what-if in plain English' }]}>
    <Screen src="fleetscope.jpg" url="FleetScope" width={TW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 30, x: 800, y: 450, z: 1 }, { f: 60, x: 600, y: 120, z: 1.6 }, { f: 160, x: 650, y: 120, z: 1.6 }, { f: 190, x: 640, y: 260, z: 1.5 }, { f: 260, x: 640, y: 260, z: 1.5 }, { f: 290, x: 880, y: 550, z: 1.4 }, { f: 340, x: 880, y: 550, z: 1.4 }, { f: 370, x: 1060, y: 120, z: 1.6 }]}
      cursor={[{ f: 20, x: 900, y: 500 }, { f: 60, x: 480, y: 56 }, { f: 110, x: 800, y: 56 }, { f: 190, x: 330, y: 290 }, { f: 290, x: 860, y: 540 }, { f: 370, x: 1060, y: 95 }]}
      clicks={[70, 120, 380]}
      boxes={[{ from: 60, to: 100, x: 218, y: 42, w: 529, h: 28, color: C.plan }, { from: 100, to: 165, x: 759, y: 42, w: 84, h: 29, color: C.plan }, { from: 180, to: 265, x: 222, y: 187, w: 452, h: 142, color: C.account }, { from: 280, to: 345, x: 730, y: 478, w: 256, h: 130, color: C.bad }, { from: 360, x: 859, y: 79, w: 472, h: 31, color: C.verify }]} />
  </HowTo>
);

export const HPathDoctor: React.FC = () => (
  <HowTo n="Observe · 1" tool="Hybrid Path Doctor" goal="How to find why a cross-site request was slow" color={C.verify}
    source="Its synthetic incident: the on-prem attempt failed and the cloud retry succeeded, 190 ms against a 175 ms target."
    steps={[{ at: 0, title: 'Export a LiteLLM trace, or try the sample', detail: 'payload-free: no prompts leave' }, { at: 110, title: 'Drop it on the page', detail: '$ aiinfra hybrid doctor trace.json' }, { at: 200, title: 'Read which attempt cost the time' }, { at: 300, title: 'See what evidence is missing', detail: 'unknown is never read as healthy' }]}>
    <Screen src="pathdoctor.jpg" url="Hybrid Path Doctor" width={TW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 40, x: 800, y: 450, z: 1 }, { f: 70, x: 700, y: 320, z: 1.4 }, { f: 190, x: 700, y: 330, z: 1.4 }, { f: 220, x: 800, y: 790, z: 1.45 }, { f: 380, x: 900, y: 790, z: 1.5 }]}
      cursor={[{ f: 20, x: 900, y: 600 }, { f: 60, x: 400, y: 295 }, { f: 130, x: 800, y: 370 }, { f: 220, x: 700, y: 812 }, { f: 310, x: 1150, y: 812 }]}
      clicks={[70]}
      boxes={[{ from: 60, to: 105, x: 303, y: 275, w: 200, h: 40, color: C.verify }, { from: 110, to: 195, x: 303, y: 328, w: 994, h: 86, color: C.verify }, { from: 215, to: 295, x: 303, y: 795, w: 700, h: 65, color: C.account }, { from: 305, x: 1000, y: 765, w: 297, h: 100, color: C.bad }]} />
  </HowTo>
);

export const HGpuHealth: React.FC = () => (
  <HowTo n="Observe · 2" tool="gpu-health" goal="How to catch a failing GPU before it fails a job" color={C.good}
    source="`aiinfra gpu-health demo`: a synthetic 32-GPU fleet with planted problems. On yours: `gpu-health analyze --samples … --jobs …`."
    steps={[{ at: 0, title: 'Analyze the fleet', detail: 'DCGM, AMD, Gaudi, Neuron, TPU or SambaNova samples' }, { at: 130, title: 'Read who is suspect, and why' }, { at: 250, title: 'Approve the fix it proposes', detail: 'nothing runs until a person approves' }]}>
    <StepTerm blocks={[
      { at: 10, cmd: 'aiinfra gpu-health demo', out: [['32 GPUs · effective utilization 41% · idle allocated 432 GPU-h', C.ink], ['potential savings $7,835/week (9.8 GPUs)', C.good], ['states: serving 25, quarantined 2, suspect 5']] },
      { at: 130, cmd: 'gpu-health actions list --status proposed', out: [['proposed  approve  swap-at-checkpoint:train-llm@n2/5  ≈$3,297/wk', C.account], ['  clock-limited 45% of busy time; 18°C hotter than peers;'], ['  rank 13 is 26% slower than the job median: every rank waits'], ['proposed  approve  swap-at-checkpoint:train-llm@n1/2', C.account], ['  2 silent-data-corruption events in 7 days (loss-spike, nan)']] },
      { at: 250, cmd: 'gpu-health actions approve \'swap-at-checkpoint:train-llm@n2/5\' --by "Your Name"', out: [['approved swap-at-checkpoint:train-llm@n2/5 by Your Name', C.good]] },
    ]} />
  </HowTo>
);

export const HFleetops: React.FC = () => (
  <HowTo n="Observe · 3" tool="fleetops" goal="How to find the root cause of a failure spike" color={C.verify}
    source="`aiinfra demo` on a real week of the Philly GPU cluster (552 machines) · `fleetops nvsentinel-coverage` on its example fleet (synthetic)."
    steps={[{ at: 0, title: 'Load the telemetry you have', detail: 'exporters, Kubernetes, Slurm, NVSentinel, logs' }, { at: 120, title: 'Find the spikes and what caused them' }, { at: 250, title: 'Check nothing is blind', detail: 'which GPU nodes no monitor watches' }]}>
    <StepTerm blocks={[
      { at: 10, cmd: 'npx aiinfra-tools demo', out: [['Observe: load a real week of a 552-machine GPU cluster'], ['→ 315,422 GPU-hours of training attempts;', C.ink], ['  20% of them in attempts that failed or were restarted.', C.bad]] },
      { at: 120, cmd: 'fleetops rca detect --diagnose --store fleet-data', out: [['→ 9 incidents. 6 of them: one namespace failing in bulk', C.ink], ['  2017-11-09T00:50  One namespace (6214e9) owns 86% of the failures [high]', C.account], ['  2017-11-10T10:50  One namespace (6214e9) owns 96% of the failures [high]', C.account]] },
      { at: 250, cmd: 'fleetops nvsentinel-coverage nodes.json pods.json', out: [['6 GPU nodes, 36 GPUs: blind 3 (16 GPUs, 44%), at risk 1', C.ink], ['CRITICAL monitor-paused gpu-a02: paused-for-driver-upgrade', C.bad], ['HIGH     monitor-not-ready gpu-b01: 14 restarts', C.account]] },
    ]} />
  </HowTo>
);

export const HInference: React.FC = () => (
  <HowTo n="Simulate" tool="inference-ops" goal="How to plan for a site going down" color={C.plan}
    source="`aiinfra inference survive`, `spill` and `vllm-preflight` on their bundled examples."
    steps={[{ at: 0, title: 'Describe your sites and models', detail: 'peak demand, replicas, zones, providers' }, { at: 120, title: 'Find what each failure leaves short' }, { at: 220, title: 'Price the overflow', detail: 'on-demand, neocloud or the API' }, { at: 320, title: 'Check the next upgrade before it rolls out' }]}>
    <StepTerm keep={16} blocks={[
      { at: 10, out: [['# fleet.yaml', C.muted], ['chat-70b:', C.ink], ['  demand_rps: 40'], ['  deployments:'], ['    - { site: dc1, zone: dc1/row-a, replicas: 3, rps: 8 }'], ['    - { site: neocloud-west, replicas: 1, rps: 8 }'], ['    - { site: api-provider, kind: api, rps: 15 }']] },
      { at: 120, cmd: 'aiinfra inference survive --fleet fleet.yaml', out: [['7 scenarios × 3 models; 5 leave a model short of its peak', C.ink], ['site dc1 down: chat-70b has 23.0 of 40.0 req/s', C.bad]] },
      { at: 220, cmd: 'aiinfra inference spill --demand demand.csv --options options.yaml', out: [['Cheapest: on-demand neocloud-h100, rest to api-provider, $20,417 a year', C.good]] },
      { at: 320, cmd: 'aiinfra inference vllm-preflight --profile deploy/ --target 0.35', out: [['vLLM 0.35 preflight: blocked (3 blocking, 3 warnings, 1 info)', C.bad]] },
    ]} />
  </HowTo>
);

export const HLedger: React.FC = () => (
  <HowTo n="Account · 1" tool="gpu-ledger" goal="How to charge back GPU-hours, and find the waste" color={C.neo}
    source="Step 1: the test fixtures (Kubernetes pods and nodes, DCGM, vLLM). Steps 2–3: `aiinfra ledger demo`, a synthetic week with waste planted to find."
    steps={[{ at: 0, title: 'Bring usage in', detail: 'Kubernetes, Slurm, OpenCost, cloud bills, CSV' }, { at: 120, title: 'See who used what, and how much was useful' }, { at: 240, title: 'Get the savings, each with an owner' }]}>
    <StepTerm blocks={[
      { at: 10, cmd: 'gpu-ledger import k8s --pods pods.json --prom dcgm.json --out usage.jsonl', out: [['790 usage record(s), 1,583 GPU-h → usage.jsonl', C.good]] },
      { at: 120, cmd: 'gpu-ledger report --usage usage.jsonl --by org', out: [['allocated 18,781 GPU-h, $25,462', C.ink], ['useful 84% · idle 15% · lost 1% → $4,391 not buying work', C.account]] },
      { at: 240, cmd: 'gpu-ledger insights --usage usage.jsonl', out: [['$24,192/mo  neocloud H100 commitment 50% used', C.neo], ['  → move overflow onto the commitment, or shrink it at renewal'], ['$6,126/mo   llama33-70b: $0.63/1M tokens on H200, $1.16 on H100', C.neo], ['  → move llama33-70b replicas from H100 to H200']] },
    ]} />
  </HowTo>
);

export const HHarness: React.FC = () => (
  <HowTo n="Account · 2" tool="harness-ledger" goal="How to cut your agent's token bill" color={C.account}
    source="`aiinfra assess --demo` and `aiinfra advise --demo`: a synthetic agent workload. On your logs: `aiinfra assess ~/.claude/projects`."
    steps={[{ at: 0, title: 'Assess your agent logs', detail: 'Claude Code, Codex, OpenTelemetry, Langfuse' }, { at: 140, title: 'See every change that moves the cost' }, { at: 260, title: 'Dry-run the best combination' }]}>
    <StepTerm blocks={[
      { at: 10, cmd: 'aiinfra assess --demo', out: [['1,879 calls in 660 sessions; input:output 72:1; 81% from cache', C.ink], ['TTFT: 709 ms → 429 ms (−39%)', C.good], ['cost per month: $2,250.68 → $1,338.68 (−41%)', C.good]] },
      { at: 140, cmd: 'aiinfra advise --demo --goal cost', out: [['tool-output-cap   harness   −22%   risk quality', C.account], ['prompt-layout     prompt    −21%   risk none', C.account], ['cache-lifetime    cache    −8.1%   risk none', C.account]] },
      { at: 260, cmd: 'aiinfra advise --demo --goal cost --apply tool-output-cap', out: [['Best combination: tool-output-cap + prompt-layout + unused-tools', C.ink], ['  + output-budget + cache-lifetime → $1339 (−41%)', C.good]] },
    ]} />
  </HowTo>
);

export const HDeploy: React.FC = () => (
  <HowTo n="Run it" tool="Deploy" goal="How to install it on your fleet" color={C.plan}
    source="The deploy page writes the exact commands and the values file; it runs nothing and stores nothing. Air-gapped: `aiinfra airgap`."
    steps={[{ at: 0, title: 'See what this machine has', detail: '$ npx aiinfra-tools scan' }, { at: 80, title: 'Choose a hub, or a site joining one' }, { at: 160, title: 'Choose where it runs' }, { at: 250, title: 'Copy the install command' }, { at: 330, title: 'Check every signal arrives', detail: '$ npx aiinfra-tools doctor' }]}>
    <Screen src="deploy.jpg" url="Deploy AIInfraTools" width={TW}
      cam={[{ f: 0, x: 800, y: 450, z: 1 }, { f: 70, x: 800, y: 450, z: 1 }, { f: 100, x: 480, y: 320, z: 1.4 }, { f: 150, x: 480, y: 320, z: 1.4 }, { f: 180, x: 480, y: 560, z: 1.4 }, { f: 240, x: 480, y: 560, z: 1.4 }, { f: 270, x: 1060, y: 380, z: 1.4 }, { f: 320, x: 1060, y: 380, z: 1.4 }, { f: 350, x: 1060, y: 500, z: 1.4 }]}
      cursor={[{ f: 60, x: 800, y: 600 }, { f: 100, x: 268, y: 294 }, { f: 180, x: 268, y: 483 }, { f: 270, x: 1322, y: 367 }, { f: 350, x: 1322, y: 507 }]}
      clicks={[110, 190, 285, 365]}
      boxes={[{ from: 95, to: 155, x: 243, y: 273, w: 478, h: 105, color: C.plan }, { from: 175, to: 245, x: 243, y: 462, w: 478, h: 260, color: C.plan }, { from: 265, to: 325, x: 776, y: 346, w: 580, h: 40, color: C.account }, { from: 345, x: 776, y: 486, w: 580, h: 40, color: C.good }]} />
  </HowTo>
);

export const HAgents: React.FC = () => (
  <HowTo n="For agents" tool="MCP and Agent Skills" goal="How to give your agent the tools" color={C.plan}
    source="The agent turn is illustrative; the answer is the demo fleet's, the same the Studio shows. Agents read, simulate and plan; people approve."
    steps={[{ at: 0, title: 'Add the MCP server', detail: '52 tools, read-only' }, { at: 110, title: 'Ask in your agent' }, { at: 230, title: 'Approve what it proposes, yourself' }]}>
    <StepTerm keep={8} blocks={[
      { at: 10, cmd: 'claude mcp add aiinfra -- npx -y aiinfra-tools mcp', out: [['# 52 tools: read, simulate and plan; never apply, approve or execute', C.muted]] },
      { at: 110, out: [['> Which pools are over their TTFT target?', C.ink], ['  fleet_saved_query pools_over_ttft { target_s: 1 }', C.verify], ['  3 pools over 1 s TTFT p99; worst chat-70b at 3.8 s.', C.ink2]] },
      { at: 230, cmd: 'aiinfra gpu-health actions approve <id> --by "Your Name"', out: [['# the only way a change happens: a person, by name, in the audit log', C.muted]] },
    ]} />
  </HowTo>
);

export const TCta: React.FC = () => {
  const { durationInFrames } = useVideoConfig();
  const glow = interpolate(useCurrentFrame(), [0, durationInFrames], [0.2, 0.5]);
  return (
    <Scene>
      <AbsoluteFill style={{ background: `radial-gradient(circle at 50% 55%, ${C.plan}${Math.round(glow * 64).toString(16).padStart(2, '0')}, transparent 60%)` }} />
      <AbsoluteFill style={{ padding: '80px 120px', justifyContent: 'center', alignItems: 'center', textAlign: 'center' }}>
        <Kicker color={C.plan} at={2}>Try it</Kicker>
        <Title at={8} size={86}>Open the Studio, then point it at your fleet.</Title>
        <Rise at={26}><div style={{ marginTop: 40, fontSize: 32, fontFamily: MONO, color: C.ink2 }}>hardikashah-eng.github.io/AIInfraTools/studio/</div></Rise>
        <Rise at={36}><div style={{ marginTop: 16, fontSize: 32, fontFamily: MONO, color: C.ink2 }}><span style={{ color: C.plan }}>$ </span>npx aiinfra-tools demo</div></Rise>
        <Rise at={50}><div style={{ marginTop: 44, fontSize: 30, fontFamily: MONO, color: C.ink2 }}>github.com/hardikashah-eng/AIInfraTools</div></Rise>
        <Rise at={58}><div style={{ marginTop: 12, fontSize: 24, color: C.muted }}>Open source · Apache-2.0</div></Rise>
      </AbsoluteFill>
    </Scene>
  );
};
