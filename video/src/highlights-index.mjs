// "What's new in 0.5.1" (src/highlights.tsx): scene order and length in frames at 30 fps, as for the promo
// (scenes-index.mjs). `frames` is the landscape cut, `li` the LinkedIn cut; both 56.5 s.
//   Hook 4 s · Intro 7 · Assess 6 · Suggest 7.5 · Where you work 7 · Dry run and gates 7 · In the pages 6 · Stays current 6 · CTA 6
export const SCENES = [
  { id: 'HHook', li: 120, frames: 120, busiest: 60 },
  { id: 'HIntro', li: 210, frames: 210, busiest: 180 },
  { id: 'HAssess', li: 180, frames: 180, busiest: 160 },
  { id: 'HSuggest', li: 225, frames: 225, busiest: 200 },
  { id: 'HWhere', li: 210, frames: 210, busiest: 190 },
  { id: 'HAdvise', li: 210, frames: 210, busiest: 190 },
  { id: 'HPages', li: 180, frames: 180, busiest: 150 },
  { id: 'HCurrent', li: 180, frames: 180, busiest: 150 },
  { id: 'HCTA', li: 180, frames: 180, busiest: 150 },
];
