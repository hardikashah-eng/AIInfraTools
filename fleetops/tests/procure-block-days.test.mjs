// fleetops procure aws-blocks: the length notes agree with each other and with the --days asked. AWS sells Capacity
// Blocks in 1-day steps up to 14 days and 7-day steps up to 182 days
// (docs.aws.amazon.com/AWSEC2/latest/UserGuide/capacity-blocks-purchase.html, cited in src/procure.mjs).
// Before: --days 185 printed "asking for 189 days instead of 185" and then "at most 182: asking for 182", and
// --days 14.5 said "instead of 15", a number nobody typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { awsCapacityBlocks } from '../src/procure.mjs';

const from = Date.parse('2027-01-04T00:00:00Z') / 1000;
const lengthNotes = r => r.notes.filter(n => /^Capacity Blocks (longer|run|come in whole)/.test(n));
const hours = r => r.argv[r.argv.indexOf('--capacity-duration-hours') + 1];

test('over 182 days: one note, asking for 182 of the days asked, never a longer length it does not ask for', () => {
  for (const days of [183, 185, 400]) {
    const r = awsCapacityBlocks({ chip: 'H100', gpus: 16, days, from });
    assert.equal(r.days, 182); assert.equal(hours(r), String(182 * 24));
    const notes = lengthNotes(r);
    assert.equal(notes.length, 1, `one length note for ${days} days: ${notes.join(' | ')}`);
    assert.match(notes[0], new RegExp(`at most 182 days: asking for 182 of the ${days} days asked`));
    assert.doesNotMatch(r.notes.join(' '), /asking for (189|406) days/);
  }
});

test('a fractional --days is named as asked, not as the whole day it was rounded to', () => {
  const r = awsCapacityBlocks({ chip: 'H100', gpus: 16, days: 14.5, from });
  assert.equal(r.days, 21);
  assert.deepEqual(lengthNotes(r), ['Capacity Blocks longer than 14 days come in 7-day steps: asking for 21 days instead of 14.5.']);
  const s = awsCapacityBlocks({ chip: 'H100', gpus: 16, days: 3.5, from });
  assert.equal(s.days, 4);
  assert.deepEqual(lengthNotes(s), ['Capacity Blocks come in whole days: asking for 4 instead of 3.5.']);
});

test('lengths AWS sells as they are get no length note', () => {
  for (const days of [1, 10, 14, 21, 182]) {
    const r = awsCapacityBlocks({ chip: 'H100', gpus: 16, days, from });
    assert.equal(r.days, days); assert.deepEqual(lengthNotes(r), [], `${days} days`);
  }
  assert.equal(awsCapacityBlocks({ chip: 'H100', gpus: 16, days: 20, from }).days, 21);
});

test('the CLI prints the one note for --days 185', () => {
  const cli = fileURLToPath(new URL('../tools/fleetops.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [cli, 'procure', 'aws-blocks', '--gpu', 'H100', '--gpus', '16', '--days', '185', '--from', '2027-01-04'], { encoding: 'utf8' });
  assert.match(out, /for 182 day\(s\)/);
  assert.match(out, /- Capacity Blocks run at most 182 days: asking for 182 of the 185 days asked; the rest needs another block\./);
  assert.doesNotMatch(out, /189/);
});
