// Scene order and length in frames at 30 fps: `frames` for the landscape cut (1920×1080, 67 s), `li` for the LinkedIn
// cut (1080×1350, 58.5 s). `busiest` is the frame with the most on screen (for --stills).
// Plain JavaScript so scripts/render-scenes.mjs can read it without a bundler; Root.tsx maps ids to components.
export const SCENES = [
  { id: 'Hook', li: 165, frames: 165, busiest: 140 },
  { id: 'Title', li: 105, frames: 120, busiest: 100 },
  { id: 'Loop', li: 150, frames: 180, busiest: 150 },
  { id: 'Sizer', li: 180, frames: 210, busiest: 170 },
  { id: 'FleetScope', li: 180, frames: 210, busiest: 170 },
  { id: 'Verify', li: 195, frames: 210, busiest: 180 },
  { id: 'Diagnose', li: 165, frames: 195, busiest: 170 },
  { id: 'Account', li: 165, frames: 195, busiest: 170 },
  { id: 'Deploy', li: 180, frames: 210, busiest: 190 },
  { id: 'Agents', li: 120, frames: 150, busiest: 130 },
  { id: 'Outro', li: 150, frames: 165, busiest: 130 },
];
