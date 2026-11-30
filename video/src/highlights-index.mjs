// "What's new in 0.5" (src/highlights.tsx): scene order and length in frames at 30 fps, as for the promo
// (scenes-index.mjs). `frames` is the landscape cut, `li` the LinkedIn cut; both 45 s.
//   00–04 Hook · 04–10 Assess · 10–18 Suggest · 18–26 Where you work · 26–33 Dry run and gates · 33–39 In the pages · 39–45 CTA
export const SCENES = [
  { id: 'HHook', li: 120, frames: 120, busiest: 60 },
  { id: 'HAssess', li: 180, frames: 180, busiest: 160 },
  { id: 'HSuggest', li: 240, frames: 240, busiest: 200 },
  { id: 'HWhere', li: 240, frames: 240, busiest: 200 },
  { id: 'HAdvise', li: 210, frames: 210, busiest: 190 },
  { id: 'HPages', li: 180, frames: 180, busiest: 150 },
  { id: 'HCTA', li: 180, frames: 180, busiest: 150 },
];
