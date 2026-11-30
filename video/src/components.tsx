import React, { createContext, useContext } from 'react';
import { AbsoluteFill, Easing, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { C, FONT, MONO } from './theme';

const ease = Easing.bezier(0.22, 1, 0.36, 1);

/** Landscape (1920×1080, YouTube, the README) or portrait (1080×1350, LinkedIn's 4:5 feed). Scenes lay out by it. */
export const FormatCtx = createContext<'landscape' | 'portrait'>('landscape');
export const usePortrait = () => useContext(FormatCtx) === 'portrait';

/** 0→1 over [start, start+dur] frames, eased. */
export const prog = (frame: number, start: number, dur = 18) =>
  interpolate(frame, [start, start + dur], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });

/** Every scene: the canvas, a fade in from and out to the canvas colour (so scenes join cleanly when concatenated). */
export const Scene: React.FC<{ children: React.ReactNode; fade?: number; fadeIn?: boolean }> = ({ children, fade = 10, fadeIn = true }) => {
  const f = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  // the first scene starts fully drawn (fadeIn false): frame 0 is the thumbnail feeds show before playback
  const o = Math.min(fadeIn ? prog(f, 0, fade) : 1, 1 - prog(f, durationInFrames - fade, fade));
  return (
    <AbsoluteFill style={{ background: C.bg, fontFamily: FONT, color: C.ink }}>
      <Backdrop />
      <AbsoluteFill style={{ opacity: o }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};

/** A faint grid and glow, so the dark canvas isn't flat. */
const Backdrop: React.FC = () => (
  <AbsoluteFill>
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${C.line}33 1px, transparent 1px), linear-gradient(90deg, ${C.line}33 1px, transparent 1px)`,
        backgroundSize: '64px 64px',
        maskImage: 'radial-gradient(ellipse at 50% 40%, black 30%, transparent 75%)',
      }}
    />
    <AbsoluteFill style={{ background: `radial-gradient(circle at 50% -10%, ${C.plan}22, transparent 55%)` }} />
  </AbsoluteFill>
);

/** Text that rises and fades in. */
export const Rise: React.FC<{ at: number; children: React.ReactNode; dy?: number; style?: React.CSSProperties }> = ({ at, children, dy = 24, style }) => {
  const p = at <= 0 ? 1 : prog(useCurrentFrame(), at);
  return <div style={{ opacity: p, transform: `translateY(${(1 - p) * dy}px)`, ...style }}>{children}</div>;
};

/** The small label above a heading: which stage of the loop this is. */
export const Kicker: React.FC<{ color: string; children: React.ReactNode; at?: number }> = ({ color, children, at = 0 }) => (
  <Rise at={at}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 26, fontWeight: 600, letterSpacing: 3, textTransform: 'uppercase', color }}>
      <div style={{ width: 14, height: 14, borderRadius: 4, background: color }} />
      {children}
    </div>
  </Rise>
);

export const Title: React.FC<{ at?: number; children: React.ReactNode; size?: number }> = ({ at = 4, children, size = 64 }) => (
  <Rise at={at}>
    <div style={{ fontSize: size, fontWeight: 700, lineHeight: 1.1, letterSpacing: -1.5, marginTop: 18 }}>{children}</div>
  </Rise>
);

/** A number that counts up to its value. */
export const Count: React.FC<{ to: number; at: number; dur?: number; prefix?: string; suffix?: string; decimals?: number }> = ({ to, at, dur = 30, prefix = '', suffix = '', decimals = 0 }) => {
  const v = to * prog(useCurrentFrame(), at, dur);
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {prefix}
      {v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
      {suffix}
    </span>
  );
};

/** A stat: big number, short label. */
export const Stat: React.FC<{ at: number; value: React.ReactNode; label: string; color?: string; width?: number }> = ({ at, value, label, color = C.ink, width = 340 }) => (
  <Rise at={at} style={{ width }}>
    <div style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 18, padding: '22px 26px' }}>
      <div style={{ fontSize: 54, fontWeight: 700, color, letterSpacing: -1 }}>{value}</div>
      <div style={{ fontSize: 22, color: C.ink2, marginTop: 6, lineHeight: 1.3 }}>{label}</div>
    </div>
  </Rise>
);

/** A screenshot of one of the tools in a browser window, with a slow push in. */
export const Browser: React.FC<{ src: string; url: string; at?: number; width: number; zoomFrom?: number; zoomTo?: number; origin?: string; aspect?: number }> = ({ src, url, at = 0, width, zoomFrom = 1, zoomTo = 1.06, origin = '50% 30%', aspect = 900 / 1600 }) => {
  const f = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const p = prog(f, at, 20);
  const z = interpolate(f, [at, durationInFrames], [zoomFrom, zoomTo], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const h = width * aspect; // height / width of the screenshot
  return (
    <div style={{ opacity: p, transform: `translateY(${(1 - p) * 40}px)`, width, borderRadius: 16, overflow: 'hidden', border: `1px solid ${C.line}`, boxShadow: '0 30px 80px rgba(0,0,0,.5)', background: C.panel }}>
      <div style={{ height: 44, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', background: C.panel2, borderBottom: `1px solid ${C.line}` }}>
        {['#f0615a', '#e8b04a', '#3ccf8e'].map(c => <div key={c} style={{ width: 13, height: 13, borderRadius: 7, background: c, opacity: 0.8 }} />)}
        <div style={{ marginLeft: 14, fontFamily: MONO, fontSize: 17, color: C.muted }}>{url}</div>
      </div>
      <div style={{ height: h, overflow: 'hidden' }}>
        <Img src={staticFile(src)} style={{ width, height: h, transform: `scale(${z})`, transformOrigin: origin }} />
      </div>
    </div>
  );
};

/** A terminal that types its commands, then shows their output. */
export const Terminal: React.FC<{ lines: { cmd?: string; out?: string; color?: string }[]; at?: number; cps?: number; width?: number; fontSize?: number }> = ({ lines, at = 0, cps = 38, width = 1300, fontSize = 30 }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  let t = at;
  const rows: React.ReactNode[] = [];
  lines.forEach((l, i) => {
    if (l.cmd !== undefined) {
      const n = Math.max(0, Math.floor(((f - t) / fps) * cps));
      const shown = l.cmd.slice(0, n);
      const typing = n > 0 && n < l.cmd.length;
      if (f >= t)
        rows.push(
          <div key={i} style={{ whiteSpace: 'pre' }}>
            <span style={{ color: C.plan }}>$ </span>
            {shown}
            {(typing || (n >= l.cmd.length && i === lines.length - 1)) && Math.floor(f / 15) % 2 === 0 ? <span style={{ background: C.ink2 }}>&nbsp;</span> : null}
          </div>,
        );
      t += Math.ceil((l.cmd.length / cps) * fps) + 8;
    } else if (l.out !== undefined) {
      if (f >= t) rows.push(<div key={i} style={{ whiteSpace: 'pre', color: l.color ?? C.ink2, opacity: prog(f, t, 8) }}>{l.out}</div>);
      t += 6;
    }
  });
  return (
    <div style={{ width, background: '#070b16', border: `1px solid ${C.line}`, borderRadius: 16, boxShadow: '0 30px 80px rgba(0,0,0,.5)', overflow: 'hidden' }}>
      <div style={{ height: 40, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', background: C.panel2 }}>
        {['#f0615a', '#e8b04a', '#3ccf8e'].map(c => <div key={c} style={{ width: 12, height: 12, borderRadius: 6, background: c, opacity: 0.8 }} />)}
      </div>
      <div style={{ padding: '26px 32px', fontFamily: MONO, fontSize, lineHeight: 1.55, color: C.ink, minHeight: fontSize * 1.55 * 2 }}>{rows}</div>
    </div>
  );
};

export const Chip: React.FC<{ at: number; color: string; children: React.ReactNode; size?: number }> = ({ at, color, children, size = 26 }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - at, fps, config: { damping: 14, mass: 0.6 } });
  return (
    <div style={{ transform: `scale(${s})`, opacity: Math.min(1, s), padding: '12px 22px', borderRadius: 999, border: `2px solid ${color}`, color, fontSize: size, fontWeight: 600, background: `${color}14`, whiteSpace: 'nowrap' }}>
      {children}
    </div>
  );
};

/** Small print, for where a number comes from. */
export const Source: React.FC<{ children: React.ReactNode; at?: number }> = ({ children, at = 30 }) => (
  <div style={{ position: 'absolute', left: usePortrait() ? 70 : 120, bottom: usePortrait() ? 44 : 54, fontSize: 20, color: C.muted, opacity: prog(useCurrentFrame(), at) }}>{children}</div>
);
