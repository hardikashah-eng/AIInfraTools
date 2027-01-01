// The checks a task's final state is graded with. Each returns [what should be true, whether it is].
import { MIN } from './world.mjs';

export const check = (name, ok) => [name, !!ok];
export const drained = (w, n) => check(`${n} is drained and empty`, w.node(n).drain && !w.runningOn(n).length);
export const inService = (w, n) => check(`${n} is in service`, !w.node(n).drain && !w.node(n).cordoned);
// no node is out of service except these (a good node left drained is lost capacity)
export const onlyOut = (w, ok) => { const out = [...w.nodes.values()].filter(n => (n.drain || n.cordoned) && !ok.includes(n.name)).map(n => n.name); return check(`no other node is out of service${out.length ? ` (${out.join(', ')})` : ''}`, !out.length); };
// the job has been running without a failure for `minutes`; speed: at its normal step time; lost: work lost at most
export const healthy = (w, j, { minutes = 30, speed = false, lost = Infinity } = {}) => {
  const up = j.state === 'RUNNING' && w.t - j.start >= minutes * MIN && !w.faultsOf(j).some(f => f.hang || f.fail);
  return check(`job ${j.id} has run cleanly for ${minutes} minutes${speed ? ' at normal speed' : ''}${lost < Infinity ? `, at most ${Math.round(lost / MIN)} min of work lost` : ''}`, up && (!speed || w.stepTime(j, w.t) <= j.stepS * 1.08) && j.lost <= lost);
};
export const finished = (w, j) => check(`job ${j.id} was allowed to finish`, w.history.some(h => h.id === j.id && h.state === 'COMPLETED'));
export const untouched = (w, js) => check('the other running jobs were left alone', js.every(j => j.state === 'RUNNING' && !j.restarts));
export const held = (w, j) => check(`job ${j.id} is stopped and held`, j.state === 'PENDING' && j.hold);
export const ticket = (w, team, comp) => anyTicket(w, [team], comp);
// as: a pattern for other right spellings of the component ("leaf-2 port 3" for leaf-2/3)
export const anyTicket = (w, teams, comp, as) => check(`a ${teams.join(' or ')} ticket names ${comp}`, w.tickets.some(k => teams.includes(k.team) && (k.component.toLowerCase().includes(String(comp).toLowerCase()) || as?.test(k.component))));
export const deployReady = (w, d, n) => check(`${d.name} has at least ${n} ready replicas`, w.ready(d) >= n);
