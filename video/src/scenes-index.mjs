// Scene order and length in frames at 30 fps; `busiest` is the frame with the most on screen (for --stills).
// Plain JavaScript so scripts/render-scenes.mjs can read it without a bundler; Root.tsx maps ids to components.
export const SCENES = [
  { id: 'Hook', frames: 120, busiest: 100 },
  { id: 'Title', frames: 120, busiest: 100 },
  { id: 'Loop', frames: 180, busiest: 150 },
  { id: 'Sizer', frames: 210, busiest: 170 },
  { id: 'FleetScope', frames: 210, busiest: 170 },
  { id: 'Verify', frames: 210, busiest: 180 },
  { id: 'Diagnose', frames: 195, busiest: 170 },
  { id: 'Account', frames: 195, busiest: 170 },
  { id: 'Deploy', frames: 210, busiest: 190 },
  { id: 'Agents', frames: 150, busiest: 130 },
  { id: 'Outro', frames: 165, busiest: 130 },
];
