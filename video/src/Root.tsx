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
import { Account, Agents, Deploy, Diagnose, Fleet, Hook, Loop, Outro, Sizer, TitleCard, Unique, Verify } from './scenes';
import { FPS, H, W } from './theme';
// @ts-expect-error plain JS module shared with the render script
import { SCENES as SCENE_LIST } from './scenes-index.mjs';

// `Promo` plays the scenes in a row; each also renders on its own (S01-Hook, …) so scripts/render-scenes.mjs can
// encode one file per scene and join them without re-encoding. Order and lengths: scenes-index.mjs.
const COMPONENTS: Record<string, React.FC> = { Unique, Hook, Title: TitleCard, Loop, Sizer, FleetScope: Fleet, Verify, Diagnose, Account, Deploy, Agents, Outro };
export const SCENES = (SCENE_LIST as { id: string; frames: number; li: number }[]).map(s => ({ ...s, component: COMPONENTS[s.id] }));
export const TOTAL = SCENES.reduce((n, s) => n + s.frames, 0);
export const TOTAL_LI = SCENES.reduce((n, s) => n + s.li, 0);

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

export const Root: React.FC = () => (
  <>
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
