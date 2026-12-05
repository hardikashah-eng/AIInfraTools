// "What's new in 0.6" (src/release06.tsx): scene order and length in frames at 30 fps; `frames` is the landscape cut,
// `li` the LinkedIn cut (the same lengths). `busiest` is the frame scripts/render-scenes.mjs --stills checks.
//   Hook 4 s · Intro 5.5 · The gap 9 · Spillover 7 · Residency 6.5 · Failure domains 6.5 · Cold starts 6.5 · Drift 6.5
//   Path Doctor 6 · Inside each site 7 · Checked 8 · CTA 6.5  = 79.5 s
export const SCENES = [
  { id: 'RHook', li: 120, frames: 120, busiest: 60 },
  { id: 'RIntro', li: 165, frames: 165, busiest: 150 },
  { id: 'RGap', li: 270, frames: 270, busiest: 250 },
  { id: 'RSpill', li: 210, frames: 210, busiest: 190 },
  { id: 'RResidency', li: 195, frames: 195, busiest: 180 },
  { id: 'RSurvive', li: 195, frames: 195, busiest: 180 },
  { id: 'RColdstart', li: 195, frames: 195, busiest: 180 },
  { id: 'RDrift', li: 195, frames: 195, busiest: 180 },
  { id: 'RDoctor', li: 180, frames: 180, busiest: 165 },
  { id: 'REngines', li: 210, frames: 210, busiest: 190 },
  { id: 'RChecked', li: 240, frames: 240, busiest: 220 },
  { id: 'RCTA', li: 195, frames: 195, busiest: 180 },
];
