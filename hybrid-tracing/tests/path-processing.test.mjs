import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { diagnoseEvidence } from '../src/path-report.mjs';

const aws = { eventSource: 'bedrock.amazonaws.com', eventName: 'ConverseStream', awsRegion: 'us-west-2', recipientAccountId: 'fixture' };
const invoke = { ...aws, eventType: 'AwsApiCall', requestID: 'req', eventCategory: 'Management' };
const complete = (r = 'us-east-1', id = 'req', extra = {}) => ({
  ...aws, eventType: 'AwsServiceEvent', requestID: 'not-the-attempt-id',
  serviceEventDetails: { parentRequestId: id, AdditionalEventData: { additionalEntries: { inferenceRegion: r } } },
  eventCategory: 'Management', ...extra,
});
const fixture = JSON.parse(fs.readFileSync(new URL('../examples/path-evidence.json', import.meta.url)));
const attempt = { id: 'a', site: 'west', dispatched: true, outcome: 'succeeded', bedrock: { account: 'fixture', requestId: 'req' } };
const request = { id: 'synthetic-request', dataClass: 'restricted', attempts: [attempt] };
const policy = { classes: { restricted: { allowed: ['us-west-2'], allowedProcessing: ['us-west-*'] } }, sites: { west: 'us-west-2' } };
const run = (records, overrides = {}) => diagnoseEvidence({ ...fixture,
  fallback: { requests: [request], policy, cloudtrail: { Records: records }, ...overrides } });

test('dispatch west can pass while provider processing east violates; copies are not more attempts', () => {
  const records = [invoke, { ...invoke, eventCategory: 'Data' }, complete(),
    complete('us-east-1', 'req', { eventCategory: 'Data', resource: 'must_not_leak' })];
  const a = run(records);
  assert.deepEqual(a, run(records.toReversed()));
  const [r] = a.fallback.requests;
  assert.equal(r.residency.verdict, 'pass');
  assert.equal(r.processing.providerAttemptCount, 1);
  assert.equal(r.processing.attempts[0].processingRegion, 'us-east-1');
  assert.equal(r.processing.verdict, 'violation');
  assert.equal(r.placementGate, 'withhold');
  assert.equal(a.processingPlacementGate, 'withhold');
  assert.equal(a.kv.cohorts[0].recommendation, null);
  assert.doesNotMatch(JSON.stringify(a), /must_not_leak|not-the-attempt-id/);
  const b = run([invoke, complete('us-west-2')]);
  assert.equal(b.processingPlacementGate, 'policy_pass');
  assert.notEqual(b.kv.cohorts[0].recommendation, null);
});

test('missing, mismatched, ambiguous, failed or unbound evidence never passes', () => {
  for (const records of [
    [], [invoke], [invoke, complete('us-west-2', 'wrong')], [invoke, complete(), complete('us-west-2')],
    [invoke, complete('bad')], [invoke, complete('us-west-2', 'req', { eventName: 'InvokeModelWithResponseStream' })],
    [{ ...invoke, errorCode: 'FixtureError' }, complete()], [invoke, complete('us-west-2', 'req', { recipientAccountId: 'other' })],
    [null, { ...invoke, eventSource: 'other' }, complete()], [{ ...invoke, requestID: null }, complete()],
    [invoke, complete('us-west-2', null)], [invoke, { ...complete(), eventType: 'Unknown' }],
  ]) {
    const r = run(records);
    assert.equal(r.fallback.requests[0].processing.verdict, 'unknown');
    assert.equal(r.processingPlacementGate, 'withhold');
  }
  const r = run([invoke, complete('us-west-2')], { requests: [request, { ...request, id: 'second' }] });
  assert.ok(r.fallback.requests.every(x => x.processing.verdict === 'unknown'));
  for (const a of [{ ...attempt, dispatched: false }, { ...attempt, dispatched: undefined },
    { ...attempt, bedrock: undefined }, { ...attempt, dispatched: false, bedrock: undefined }]) {
    assert.equal(run([invoke, complete('us-west-2')], { requests: [{ ...request, attempts: [a] }] }).processingPlacementGate, 'withhold');
  }
  assert.equal(run([],{ requests: [] }).processingPlacementGate, 'withhold');
  assert.equal(run([],{ requests: [{ ...request, attempts: [] }] }).processingPlacementGate, 'withhold');
  assert.equal(run([invoke, complete('us-west-2')], { policy: {} }).fallback.requests[0].processing.verdict, 'unknown');
});
