// The groups claim by its exact name first. Auth0 recommends namespaced custom claims named by a URL ("Use a URL that
// you control as a namespace identifier", https://auth0.com/docs/secure/tokens/json-web-tokens/create-custom-claims),
// so the claim name has dots in it. Splitting it on dots found nothing, and every such person got a 403.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as O from '../src/oidc.mjs';

const NS = 'https://fleetops.example.com/groups';

test('a URL-namespaced groups claim is read by its exact name', () => {
  assert.deepEqual(O.groupsOf({ [NS]: ['gpu-sre', 'chat'] }, NS), ['gpu-sre', 'chat']);
  assert.deepEqual(O.groupsOf({ 'http://www.example.com/team': 'search' }, 'http://www.example.com/team'), ['search'], 'a single-valued namespaced claim');
});

test('the person is mapped, not refused, with a namespaced groups claim', () => {
  const cfg = O.normalize({ issuer: 'https://tenant.example.auth0.test/', clientId: 'c', redirectUrl: 'https://fleetops.example.com/auth/callback',
    groupsClaim: NS, groups: { 'gpu-sre': { roles: ['read', 'approve'], tenant: '*' } } });
  assert.equal(cfg.groupsClaim, NS);
  const mapped = O.mapGroups(O.groupsOf({ sub: 'auth0|1', [NS]: ['gpu-sre'] }, cfg.groupsClaim), cfg.groups);
  assert.deepEqual(mapped, { roles: ['read', 'approve'], tenant: '*', groups: ['gpu-sre'] });
});

test('dotted paths into nested claims still work, and an exact name wins over a path', () => {
  assert.deepEqual(O.groupsOf({ realm_access: { roles: ['fleet-admin'] } }, 'realm_access.roles'), ['fleet-admin']);
  assert.deepEqual(O.groupsOf({ 'a.b': ['flat'], a: { b: ['nested'] } }, 'a.b'), ['flat'], 'the claim the provider named exactly');
  assert.deepEqual(O.groupsOf({ 'a.b': null, a: { b: ['nested'] } }, 'a.b'), [], 'an exact claim that is present but empty is not read past');
  assert.deepEqual(O.groupsOf({}, NS), []);
  assert.deepEqual(O.groupsOf({}, 'toString'), [], 'only the token\'s own claims');
});
