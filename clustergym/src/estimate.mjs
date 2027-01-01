// What a run should cost, from what was measured without paying for a model:
//   first      bytes of the first request each agent program sends (its own instructions, tools and the task), dry run
//   commands, chars   cluster commands and output per task, mean of 20 blind solves (docs/RESULTS.md)
// and from two assumptions that only a paid run can replace: tokens per character, and tokens the model writes.
import { cost } from './pricing.mjs';

export const MEASURED = { first: { 'claude-code': 51506, codex: 46484, 'gemini-cli': 42668 }, commands: 61.1, chars: 50634, read_on: '2026-12-31' };
export const ASSUMED = { charsPerToken: 3, low: { commandsPerTurn: 6, output: 6000 }, high: { commandsPerTurn: 1, output: 20000 } };
// one task, one try: every turn reads the conversation so far from the cache and writes what is new to it
export function tokens(agent, k) {
  const a = ASSUMED[k], turns = Math.ceil(MEASURED.commands / a.commandsPerTurn) + 2, base = MEASURED.first[agent] / ASSUMED.charsPerToken, grow = MEASURED.chars / ASSUMED.charsPerToken + a.output;
  return { input: 0, write: Math.round(base + grow), read: Math.round(turns * (base + grow / 2)), output: a.output, requests: turns };
}
export const estimate = (agents, runs) => agents.map(({ agent, model }) => ({ agent, model, runs, low: runs * cost(model, tokens(agent, 'low')), high: runs * cost(model, tokens(agent, 'high')) }));
