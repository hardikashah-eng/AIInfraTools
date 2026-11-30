// The 45-second storyboard: scene order and length in frames at 30 fps. `frames` is the landscape cut (1920×1080),
// `li` the LinkedIn cut (1080×1350); both 45 s. `busiest` is the frame with the most on screen (for --stills).
//   00–04 Hook · 04–10 Intro · 10–18 Plan · 18–26 Verify · 26–34 Optimize · 34–40 AgentNative · 40–45 CTA
export const SCENES = [
  { id: 'Hook', li: 120, frames: 120, busiest: 100 },
  { id: 'Intro', li: 180, frames: 180, busiest: 150 },
  { id: 'Plan', li: 240, frames: 240, busiest: 200 },
  { id: 'Verify', li: 240, frames: 240, busiest: 200 },
  { id: 'Optimize', li: 240, frames: 240, busiest: 200 },
  { id: 'AgentNative', li: 180, frames: 180, busiest: 160 },
  { id: 'CTA', li: 150, frames: 150, busiest: 120 },
];
