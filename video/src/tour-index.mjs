// The how-to tour (src/tour.tsx): scene order and length in frames at 30 fps; landscape only (`li` = `frames`).
// `busiest` is the frame scripts/render-scenes.mjs --stills checks.
const S = [
  ['TIntro', 180], ['TStudioHome', 330], ['TStudioEvidence', 270], ['TStudioFleet', 240], ['TStudioAsk', 390],
  ['HSizer', 450], ['HFleetScope', 450], ['HPathDoctor', 420], ['HGpuHealth', 390], ['HFleetops', 390],
  ['HInference', 420], ['HLedger', 390], ['HHarness', 390], ['HDeploy', 420], ['HAgents', 330], ['TCta', 180],
];
export const SCENES = S.map(([id, frames]) => ({ id, frames, li: frames, busiest: frames - 20 }));
