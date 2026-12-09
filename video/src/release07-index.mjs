// "What's new in 0.7" (src/release07.tsx): scene order and length in frames at 30 fps; `frames` is the landscape cut,
// `li` the LinkedIn cut (the same lengths). `busiest` is the frame scripts/render-scenes.mjs --stills checks.
//   One GPU, five names 8.5 (frame 0 is the thumbnail) · The question 4 · Intro 5 · DRA 7 · QoS 7.5 · Blast radius 7.5 · Upgrades 7 · Governance 8
//   Also in 0.7 6 · Checked 6 · CTA 6.5  = 73 s
export const SCENES = [
  { id: 'VGap', li: 255, frames: 255, busiest: 240 },
  { id: 'VHook', li: 120, frames: 120, busiest: 60 },
  { id: 'VIntro', li: 150, frames: 150, busiest: 140 },
  { id: 'VDra', li: 210, frames: 210, busiest: 195 },
  { id: 'VQos', li: 225, frames: 225, busiest: 210 },
  { id: 'VImpact', li: 225, frames: 225, busiest: 210 },
  { id: 'VUpgrade', li: 210, frames: 210, busiest: 195 },
  { id: 'VGovern', li: 240, frames: 240, busiest: 225 },
  { id: 'VMore', li: 180, frames: 180, busiest: 165 },
  { id: 'VChecked', li: 180, frames: 180, busiest: 165 },
  { id: 'VCTA', li: 195, frames: 195, busiest: 180 },
];
