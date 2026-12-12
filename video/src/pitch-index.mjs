// The pitch videos (src/pitch.tsx): three cuts of about two minutes, one per audience, from shared product scenes.
// Lengths in frames at 30 fps; `li` equals `frames` (landscape only); `busiest` is the frame --stills checks.
const S = {
  PHookInfra: 210, PHookLead: 210, PHookInvest: 210, PWhyNow: 330, PIntro: 180, PLoop: 270, PObserve: 330,
  PDiagnose: 330, PPlan: 330, PUpgrades: 300, PApprove: 300, PVerify: 240, PAccount: 300, PGovern: 300,
  PAgents: 240, PDeploy: 270, PProof: 270, PMoat: 300, PValue: 300, PNext: 210,
  PCtaInfra: 180, PCtaLead: 210, PCtaInvest: 210,
};
const list = ids => ids.map(id => ({ id, frames: S[id], li: S[id], busiest: S[id] - 20 }));

// Platform and infra teams (~2 min): the pain, what it is, the loop, then every stage with real output, and try it.
export const INFRA = list(['PHookInfra', 'PIntro', 'PLoop', 'PObserve', 'PDiagnose', 'PPlan', 'PUpgrades', 'PApprove', 'PVerify', 'PAccount', 'PAgents', 'PDeploy', 'PNext', 'PCtaInfra']);
// Leaders and buyers (~2 min): the money and the risk first, governance, proof, and a read-only pilot.
export const LEADERS = list(['PHookLead', 'PIntro', 'PValue', 'PLoop', 'PDiagnose', 'PPlan', 'PApprove', 'PGovern', 'PAccount', 'PDeploy', 'PProof', 'PNext', 'PCtaLead']);
// Investors (~2 min): the shift, why now, the product, traction, why it wins, what's next.
export const INVESTORS = list(['PHookInvest', 'PWhyNow', 'PIntro', 'PLoop', 'PObserve', 'PPlan', 'PGovern', 'PAgents', 'PDeploy', 'PProof', 'PMoat', 'PNext', 'PCtaInvest']);
