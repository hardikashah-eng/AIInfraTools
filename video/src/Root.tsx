import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/inter/800.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import React from 'react';
import { Composition, Series, continueRender, delayRender } from 'remotion';
import { FormatCtx } from './components';
import { AgentNative, CTA, Hook, Intro, Optimize, Plan, Verify } from './scenes';
import { HAdvise, HAssess, HCTA, HCurrent, HHook, HIntro, HPages, HSuggest, HWhere } from './highlights';
import { RChecked, RColdstart, RCTA, RDoctor, RDrift, REngines, RGap, RHook, RIntro, RResidency, RSpill, RSurvive } from './release06';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as RELEASE06_LIST } from './release06-index.mjs';
import { VChecked, VCTA, VDra, VGap, VGovern, VHook, VImpact, VIntro, VMore, VQos, VUpgrade } from './release07';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as RELEASE07_LIST } from './release07-index.mjs';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as HIGHLIGHT_LIST } from './highlights-index.mjs';
import * as Pitch from './pitch';
import * as Tour from './tour';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as TOUR_LIST } from './tour-index.mjs';
// @ts-expect-error plain JS module shared with the render script
import { INFRA as PITCH_INFRA, LEADERS as PITCH_LEADERS, INVESTORS as PITCH_INVESTORS } from './pitch-index.mjs';
import { FPS, H, W } from './theme';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as SCENE_LIST } from './scenes-index.mjs';

// `Promo` plays the scenes in a row; each also renders on its own (S01-Hook, …) so scripts/render-scenes.mjs can
// encode one file per scene and join them without re-encoding. Order and lengths: scenes-index.mjs.
const COMPONENTS: Record<string, React.FC> = { Hook, Intro, Plan, Verify, Optimize, AgentNative, CTA };
export const SCENES = (SCENE_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: COMPONENTS[s.id] }));
export const TOTAL = SCENES.reduce((n, s) => n + s.frames, 0);
export const TOTAL_LI = SCENES.reduce((n, s) => n + s.li, 0);
// "What's new in 0.5": its own scenes (src/highlights.tsx), compositions Highlights / HighlightsLinkedIn, H01-… / HL01-…
const H_COMPONENTS: Record<string, React.FC> = { HHook, HIntro, HAssess, HSuggest, HWhere, HAdvise, HPages, HCurrent, HCTA };
export const HIGHLIGHTS = (HIGHLIGHT_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: H_COMPONENTS[s.id] }));
// "What's new in 0.6": src/release06.tsx, compositions Release06 / Release06LinkedIn, R01-… / RL01-…
const R_COMPONENTS: Record<string, React.FC> = { RHook, RIntro, RGap, RSpill, RResidency, RSurvive, RColdstart, RDrift, RDoctor, REngines, RChecked, RCTA };
export const RELEASE06 = (RELEASE06_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: R_COMPONENTS[s.id] }));
// "What's new in 0.7": src/release07.tsx, compositions Release07 / Release07LinkedIn, V01-… / VL01-…
const V_COMPONENTS: Record<string, React.FC> = { VHook, VIntro, VGap, VDra, VQos, VImpact, VUpgrade, VGovern, VMore, VChecked, VCTA };
export const RELEASE07 = (RELEASE07_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: V_COMPONENTS[s.id] }));

// Wait for the fonts before the first frame is captured.
const fontsReady = typeof document !== 'undefined' ? delayRender('fonts') : 0;
if (typeof document !== 'undefined')
  Promise.all(['400 20px Inter', '700 20px Inter', '800 20px Inter', '400 20px "JetBrains Mono"', '700 20px "JetBrains Mono"'].map(f => document.fonts.load(f)))
    .then(() => continueRender(fontsReady));

const Promo: React.FC = () => (
  <Series>
    {SCENES.map(s => (
      <Series.Sequence key={s.id} durationInFrames={s.frames}>
        <s.component />
      </Series.Sequence>
    ))}
  </Series>
);

// LinkedIn: 4:5 portrait, the size its feed shows largest on phones; the same scenes, laid out for it, a little shorter.
const Portrait: React.FC<{ children: React.ReactNode }> = ({ children }) => <FormatCtx.Provider value="portrait">{children}</FormatCtx.Provider>;
const PromoLinkedIn: React.FC = () => (
  <Portrait>
    <Series>
      {SCENES.map(s => (
        <Series.Sequence key={s.id} durationInFrames={s.li}>
          <s.component />
        </Series.Sequence>
      ))}
    </Series>
  </Portrait>
);

const Reel: React.FC<{ list: typeof SCENES; portrait?: boolean }> = ({ list, portrait }) => {
  const body = (
    <Series>
      {list.map(s => (
        <Series.Sequence key={s.id} durationInFrames={portrait ? s.li : s.frames}>
          <s.component />
        </Series.Sequence>
      ))}
    </Series>
  );
  return portrait ? <Portrait>{body}</Portrait> : body;
};
// The pitch videos (src/pitch.tsx): one cut per audience, landscape only. Compositions PitchInfra / PitchLeaders /
// PitchInvestors, and their scenes PI01-…, PL01-…, PV01-… for scripts/render-scenes.mjs. Order and lengths: pitch-index.mjs.
const P_COMPONENTS = Pitch as unknown as Record<string, React.FC>;
const pitchList = (l: { id: string; frames: number; li: number }[]) => l.map(s => ({ ...s, component: P_COMPONENTS[s.id] }));
export const PITCHES: { id: string; prefix: string; list: typeof SCENES }[] = [
  { id: 'PitchInfra', prefix: 'PI', list: pitchList(PITCH_INFRA) },
  { id: 'PitchLeaders', prefix: 'PL', list: pitchList(PITCH_LEADERS) },
  { id: 'PitchInvestors', prefix: 'PV', list: pitchList(PITCH_INVESTORS) },
  // The product tour (src/tour.tsx): the Intelligence Studio walkthrough, then every tool. Composition Tour, scenes T01-…
  { id: 'Tour', prefix: 'T', list: (TOUR_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: (Tour as unknown as Record<string, React.FC>)[s.id] })) },
];
const Highlights: React.FC = () => <Reel list={HIGHLIGHTS} />;
const HighlightsLinkedIn: React.FC = () => <Reel list={HIGHLIGHTS} portrait />;
const Release06: React.FC = () => <Reel list={RELEASE06} />;
const Release06LinkedIn: React.FC = () => <Reel list={RELEASE06} portrait />;
const Release07: React.FC = () => <Reel list={RELEASE07} />;
const Release07LinkedIn: React.FC = () => <Reel list={RELEASE07} portrait />;

export const Root: React.FC = () => (
  <>
    <Composition id="Highlights" component={Highlights} durationInFrames={HIGHLIGHTS.reduce((n, s) => n + s.frames, 0)} fps={FPS} width={W} height={H} />
    <Composition id="HighlightsLinkedIn" component={HighlightsLinkedIn} durationInFrames={HIGHLIGHTS.reduce((n, s) => n + s.li, 0)} fps={FPS} width={1080} height={1350} />
    {HIGHLIGHTS.map((s, i) => (
      <Composition key={s.id} id={`H${String(i + 1).padStart(2, '0')}-${s.id}`} component={s.component} durationInFrames={s.frames} fps={FPS} width={W} height={H} />
    ))}
    {HIGHLIGHTS.map((s, i) => {
      const C2 = s.component;
      const P: React.FC = () => <Portrait><C2 /></Portrait>;
      return <Composition key={`HL${s.id}`} id={`HL${String(i + 1).padStart(2, '0')}-${s.id}`} component={P} durationInFrames={s.li} fps={FPS} width={1080} height={1350} />;
    })}
    <Composition id="Release06" component={Release06} durationInFrames={RELEASE06.reduce((n, s) => n + s.frames, 0)} fps={FPS} width={W} height={H} />
    <Composition id="Release06LinkedIn" component={Release06LinkedIn} durationInFrames={RELEASE06.reduce((n, s) => n + s.li, 0)} fps={FPS} width={1080} height={1350} />
    {RELEASE06.map((s, i) => (
      <Composition key={`R${s.id}`} id={`R${String(i + 1).padStart(2, '0')}-${s.id}`} component={s.component} durationInFrames={s.frames} fps={FPS} width={W} height={H} />
    ))}
    {RELEASE06.map((s, i) => {
      const C3 = s.component;
      const P: React.FC = () => <Portrait><C3 /></Portrait>;
      return <Composition key={`RL${s.id}`} id={`RL${String(i + 1).padStart(2, '0')}-${s.id}`} component={P} durationInFrames={s.li} fps={FPS} width={1080} height={1350} />;
    })}
    <Composition id="Release07" component={Release07} durationInFrames={RELEASE07.reduce((n, s) => n + s.frames, 0)} fps={FPS} width={W} height={H} />
    <Composition id="Release07LinkedIn" component={Release07LinkedIn} durationInFrames={RELEASE07.reduce((n, s) => n + s.li, 0)} fps={FPS} width={1080} height={1350} />
    {RELEASE07.map((s, i) => (
      <Composition key={`V${s.id}`} id={`V${String(i + 1).padStart(2, '0')}-${s.id}`} component={s.component} durationInFrames={s.frames} fps={FPS} width={W} height={H} />
    ))}
    {RELEASE07.map((s, i) => {
      const C4 = s.component;
      const P: React.FC = () => <Portrait><C4 /></Portrait>;
      return <Composition key={`VL${s.id}`} id={`VL${String(i + 1).padStart(2, '0')}-${s.id}`} component={P} durationInFrames={s.li} fps={FPS} width={1080} height={1350} />;
    })}
    {PITCHES.map(p => {
      const Cut: React.FC = () => <Reel list={p.list} />;
      return <Composition key={p.id} id={p.id} component={Cut} durationInFrames={p.list.reduce((n, s) => n + s.frames, 0)} fps={FPS} width={W} height={H} />;
    })}
    {PITCHES.flatMap(p => p.list.map((s, i) => (
      <Composition key={`${p.prefix}${s.id}${i}`} id={`${p.prefix}${String(i + 1).padStart(2, '0')}-${s.id}`} component={s.component} durationInFrames={s.frames} fps={FPS} width={W} height={H} />
    )))}
    <Composition id="Promo" component={Promo} durationInFrames={TOTAL} fps={FPS} width={W} height={H} />
    <Composition id="PromoLinkedIn" component={PromoLinkedIn} durationInFrames={TOTAL_LI} fps={FPS} width={1080} height={1350} />
    {SCENES.map((s, i) => (
      <Composition key={s.id} id={`S${String(i + 1).padStart(2, '0')}-${s.id}`} component={s.component} durationInFrames={s.frames} fps={FPS} width={W} height={H} />
    ))}
    {SCENES.map((s, i) => {
      const C = s.component;
      const P: React.FC = () => <Portrait><C /></Portrait>;
      return <Composition key={`L${s.id}`} id={`L${String(i + 1).padStart(2, '0')}-${s.id}`} component={P} durationInFrames={s.li} fps={FPS} width={1080} height={1350} />;
    })}
  </>
);
