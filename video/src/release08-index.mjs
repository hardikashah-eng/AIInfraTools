// "AIInfraTools 0.8" (src/release08.tsx): scene order and length in frames at 30 fps; `frames` is the landscape cut,
// `li` the LinkedIn cut (the same lengths). `busiest` is the frame scripts/render-scenes.mjs --stills checks.
//   The fleet 7 (frame 0 is the thumbnail) · Intro 5 · The loop 8 · Every vendor 8 · Agents 7 · What runs where 8
//   Proof 8 · Security 7 · Agent-native 6 · Checked 6 · CTA 6.5  = 76.5 s
export const SCENES = [
  { id: 'EOpen', li: 210, frames: 210, busiest: 195 },
  { id: 'EIntro', li: 150, frames: 150, busiest: 140 },
  { id: 'ELoop', li: 240, frames: 240, busiest: 225 },
  { id: 'EVendors', li: 240, frames: 240, busiest: 225 },
  { id: 'EAgents', li: 210, frames: 210, busiest: 195 },
  { id: 'EHybrid', li: 240, frames: 240, busiest: 225 },
  { id: 'EProof', li: 240, frames: 240, busiest: 225 },
  { id: 'ESecure', li: 210, frames: 210, busiest: 195 },
  { id: 'EAgentNative', li: 180, frames: 180, busiest: 165 },
  { id: 'EChecked', li: 180, frames: 180, busiest: 165 },
  { id: 'ECTA', li: 195, frames: 195, busiest: 180 },
];
