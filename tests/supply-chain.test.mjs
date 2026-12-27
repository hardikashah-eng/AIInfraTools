// Signed images and binaries (backlog AIT-09; docs/design/2026-12-21-cosign-signing.md): the workflows sign keylessly
// with cosign only when they publish, verify what they signed before the run passes, ask for an OIDC token only in the
// jobs that sign, and the verify commands in docs/BINARIES.md and docs/DEPLOY.md check the identity the workflows sign
// with. The workflows are read as text (no YAML parser: the root has no dependencies), job by job and step by step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ISSUER = 'https://token.actions.githubusercontent.com';
const REPO = 'hardikashah-eng/AIInfraTools';

// the text of a top-level key's block, or of one job under `jobs:`
const block = (text, key, indent = 0) => {
  const lines = text.split('\n'), pad = ' '.repeat(indent);
  const start = lines.findIndex(l => l === `${pad}${key}:` || l.startsWith(`${pad}${key}: `));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end] === '' || lines[end].startsWith(pad + ' ') || lines[end].startsWith(pad + '#'))) end++;
  return lines.slice(start, end).join('\n');
};
const job = (text, name) => block(block(text, 'jobs'), name, 2);
// a job's steps, each as its own text, in order
const steps = jobText => jobText.split('\n      - ').slice(1).map(s => '- ' + s);
const stepIndex = (list, re) => list.findIndex(s => re.test(s));
const permissions = jobText => {
  const p = block(jobText, 'permissions', 4);
  return p ? Object.fromEntries([...p.matchAll(/^ {6}([\w-]+): (\w+)/gm)].map(m => [m[1], m[2]])) : null;
};
const hasBash = spawnSync('bash', ['-c', 'mapfile -t x < /dev/null']).status === 0;
const hasAwk = spawnSync('awk', ['BEGIN{}']).status === 0;

test('cosign-installer is pinned to one exact version everywhere it is used', () => {
  const uses = ['images.yml', 'binaries.yml'].flatMap(f => [...read(`.github/workflows/${f}`).matchAll(/uses: sigstore\/cosign-installer@(\S+)/g)].map(m => m[1]));
  assert.ok(uses.length >= 3, 'images: 1, binaries: release and verify');
  assert.equal(new Set(uses).size, 1, `one version: ${uses}`);
  assert.match(uses[0], /^(v\d+\.\d+\.\d+|[0-9a-f]{40})$/, 'an exact release tag or a commit SHA, not a moving major tag');
});

test('images.yml: signs each pushed image by digest, verifies it, and only on a push', () => {
  const wf = read('.github/workflows/images.yml'), build = job(wf, 'build');
  assert.doesNotMatch(block(wf, 'permissions'), /id-token/, 'no OIDC token for the whole workflow');
  assert.deepEqual(permissions(build), { contents: 'read', packages: 'write', 'id-token': 'write' });
  const s = steps(build);
  const iBuild = stepIndex(s, /^- id: build\n\s+uses: docker\/build-push-action@/);
  const iInstall = stepIndex(s, /uses: sigstore\/cosign-installer@/);
  const iSign = stepIndex(s, /cosign sign --yes "\$IMAGE@\$DIGEST"/);
  const iVerify = stepIndex(s, /cosign verify "\$IMAGE@\$DIGEST"/);
  assert.ok(iBuild >= 0 && iBuild < iInstall && iInstall < iSign && iSign < iVerify, `order: build ${iBuild}, install ${iInstall}, sign ${iSign}, verify ${iVerify}`);
  for (const i of [iInstall, iSign, iVerify]) assert.match(s[i], /^ {8}if: github\.event_name == 'push'$/m, `step ${i} runs only on a push, never on a pull request`);
  assert.match(s[iSign], /DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}/);
  assert.match(s[iSign], /test -n "\$DIGEST"/, 'no digest, no signature (never sign a tag)');
  assert.match(s[iVerify], new RegExp(`ISSUER=${ISSUER.replace(/\./g, '\\.')}\\n`));
  assert.match(s[iVerify], /--certificate-identity-regexp "\$ID" --certificate-oidc-issuer "\$ISSUER"/);
  assert.match(s[iVerify], /GITHUB_REF_TYPE" = tag[\s\S]*cosign verify "\$IMAGE:\$\{GITHUB_REF_NAME#v\}"/, 'a release is also verified by the version tag the docs use');
  assert.doesNotMatch(s[iVerify], /\|\| true|continue-on-error/, 'a failed verification fails the job');
  assert.doesNotMatch(build, /continue-on-error/);
});

test('images.yml: the identity it verifies is this repository\'s images.yml on main or a release tag, and nothing else', { skip: !hasBash && 'needs bash' }, () => {
  const line = read('.github/workflows/images.yml').split('\n').find(l => /^\s+ID="\^https/.test(l)).trim();
  const r = spawnSync('bash', ['-c', `${line}\nprintf '%s' "$ID"`], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: REPO } });
  assert.equal(r.status, 0, r.stderr);
  const re = new RegExp(r.stdout), wf = `https://github.com/${REPO}/.github/workflows`;
  for (const ok of [`${wf}/images.yml@refs/heads/main`, `${wf}/images.yml@refs/tags/v0.8.0`, `${wf}/images.yml@refs/tags/v1.0.0-rc.1`]) assert.match(ok, re, ok);
  for (const bad of [`${wf}/images.yml@refs/heads/feature`, `${wf}/images.yml@refs/pull/7/merge`, `${wf}/release.yml@refs/heads/main`,
    `https://github.com/${REPO}X/.github/workflows/images.yml@refs/heads/main`, `https://github.com/someone/AIInfraTools/.github/workflows/images.yml@refs/heads/main`,
    `https://github.comX${REPO}/.github/workflows/images.yml@refs/heads/main`, `${wf}/imagesXyml@refs/heads/main`, `${wf}/images.yml@refs/tags/latest`])
    assert.doesNotMatch(bad, re, bad);
  // the command docs/DEPLOY.md gives for a release checks an identity this pattern accepts
  const doc = read('docs/DEPLOY.md');
  const m = doc.match(/--certificate-identity "(https:\/\/github\.com\/[^"]+)"/);
  assert.ok(m, 'DEPLOY.md has a verify command');
  assert.match(m[1].replace('$TAG', 'v0.8.0'), re);
  assert.match(doc, new RegExp(`--certificate-oidc-issuer ${ISSUER.replace(/\./g, '\\.')}`));
  assert.match(doc, /^### Verify an image$/m, 'BINARIES.md links to DEPLOY.md#verify-an-image');
});

test('binaries.yml: only the release job gets an OIDC token; it signs every file, verifies, then uploads the bundles', () => {
  const wf = read('.github/workflows/binaries.yml');
  assert.match(wf, /^permissions: \{\}$/m, 'no default permissions');
  assert.equal(permissions(job(wf, 'build'))['id-token'], undefined, 'the build job runs on pull requests: no OIDC token');
  assert.equal(permissions(job(wf, 'verify'))['id-token'], undefined);
  assert.deepEqual(permissions(job(wf, 'verify')), { contents: 'read' });
  const rel = job(wf, 'release');
  assert.deepEqual(permissions(rel), { contents: 'write', 'id-token': 'write' });
  assert.match(rel, /\n {4}if: startsWith\(github\.ref, 'refs\/tags\/v'\)\n/, 'signing only on a release tag');
  assert.doesNotMatch(wf.slice(0, wf.indexOf('\njobs:')), /\n {2}push:\n {4}branches/, 'no signing on branch pushes');
  const s = steps(rel);
  const iInstall = stepIndex(s, /uses: sigstore\/cosign-installer@/), iSign = stepIndex(s, /cosign sign-blob/),
    iVerify = stepIndex(s, /cosign verify-blob/), iUpload = stepIndex(s, /gh release upload/);
  assert.ok(0 <= iInstall && iInstall < iSign && iSign < iVerify && iVerify < iUpload, `order: ${[iInstall, iSign, iVerify, iUpload]}`);
  assert.match(s[iSign], /cosign sign-blob --yes --bundle "\$f\.sigstore\.json" "\$f"/);
  assert.match(s[iSign], /echo SHA256SUMS\)/, 'SHA256SUMS is signed too');
  assert.match(s[iSign], /sha256sum -c SHA256SUMS[\s\S]*sign-blob/, 'checksums are checked before anything is signed');
  assert.match(s[iVerify], /ID="\$GITHUB_SERVER_URL\/\$GITHUB_REPOSITORY\/\.github\/workflows\/binaries\.yml@\$GITHUB_REF"/);
  assert.match(s[iVerify], new RegExp(`--certificate-identity "\\$ID" --certificate-oidc-issuer ${ISSUER.replace(/\./g, '\\.')}`));
  assert.match(s[iVerify], /echo SHA256SUMS\)/, 'every signed file is verified, SHA256SUMS too');
  assert.match(s[iUpload], /"\$\{bins\[@\]\}" SHA256SUMS \.\/\*\.sigstore\.json/, 'the bundles are release assets');
  assert.match(s[iUpload], /grep -v -e '\\\.sha256\$' -e '\\\.sigstore\\\.json\$'/, 'a bundle is not uploaded twice as a binary');
  assert.doesNotMatch(rel, /continue-on-error|\|\| true/);
  const verify = job(wf, 'verify');
  assert.match(verify, /needs: release/);
  assert.match(verify, /<!-- ci:verify-binaries -->/);
});

// docs/BINARIES.md's verify block, extracted with the workflow's own awk and sed, run with stand-ins for curl, cosign
// and sha256sum: it downloads what it verifies, and checks the identity the release job signs with
test('docs/BINARIES.md: the verify block the release workflow runs, end to end with stand-ins', { skip: (!hasBash || !hasAwk) && 'needs bash and awk' }, () => {
  const doc = read('docs/BINARIES.md');
  assert.match(doc, /^## Verify a download$/m);
  assert.equal(doc.split('<!-- ci:verify-binaries -->').length, 2, 'exactly one marked block');
  const run = steps(job(read('.github/workflows/binaries.yml'), 'verify')).find(s => /awk '/.test(s));
  const awk = run.split('\n').find(l => /^\s+awk '/.test(l)).trim(), sed = run.split('\n').find(l => /^\s+sed -i /.test(l)).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiinfra-sign-')), bin = path.join(dir, 'bin'), work = path.join(dir, 'clean');
  fs.mkdirSync(bin); fs.mkdirSync(work); fs.mkdirSync(path.join(dir, 'docs'));
  fs.copyFileSync(path.join(ROOT, 'docs/BINARIES.md'), path.join(dir, 'docs/BINARIES.md'));
  const log = path.join(dir, 'calls.log');
  const stub = (name, body) => { fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); };
  stub('curl', 'for a in "$@"; do case "$a" in https://*) : > "$(basename "$a")";; esac; done');
  stub('cosign', 'echo "Verified OK"');
  stub('sha256sum', 'exit 0');
  const script = path.join(dir, 'verify.sh');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, TAG: 'v9.8.7' };
  let r = spawnSync('bash', ['-euo', 'pipefail', '-c', `${awk.replace('"$RUNNER_TEMP/verify.sh"', JSON.stringify(script))}\n${sed.replace('"$RUNNER_TEMP/verify.sh"', JSON.stringify(script))}`], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(script, 'utf8');
  assert.match(text, /^TAG=v9\.8\.7$/m, 'the workflow sets TAG to the release');
  assert.doesNotMatch(text, /```/);
  r = spawnSync('bash', ['-euo', 'pipefail', script], { cwd: work, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  const base = `https://github.com/${REPO}/releases/download/v9.8.7`;
  assert.ok(calls[0].startsWith('curl ') && ['aiinfra-linux-x64', 'aiinfra-linux-x64.sigstore.json', 'SHA256SUMS', 'SHA256SUMS.sigstore.json'].every(f => calls[0].includes(`${base}/${f}`)), calls[0]);
  // the identity the release job signs and checks with, on that tag
  const tmpl = steps(job(read('.github/workflows/binaries.yml'), 'release')).find(st => /cosign verify-blob/.test(st)).match(/ID="([^"]+)"/)[1];
  const id = tmpl.replace('$GITHUB_SERVER_URL', 'https://github.com').replace('$GITHUB_REPOSITORY', REPO).replace('$GITHUB_REF', 'refs/tags/v9.8.7');
  assert.equal(id, `https://github.com/${REPO}/.github/workflows/binaries.yml@refs/tags/v9.8.7`);
  const verifies = calls.filter(c => c.startsWith('cosign verify-blob '));
  assert.deepEqual(verifies, [
    `cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json --certificate-identity ${id} --certificate-oidc-issuer ${ISSUER}`,
    `cosign verify-blob aiinfra-linux-x64 --bundle aiinfra-linux-x64.sigstore.json --certificate-identity ${id} --certificate-oidc-issuer ${ISSUER}`]);
  assert.ok(calls.indexOf(verifies[0]) < calls.findIndex(c => c.startsWith('sha256sum ')), 'the checksum list is verified before it is used');
  for (const f of ['aiinfra-linux-x64', 'SHA256SUMS', 'SHA256SUMS.sigstore.json', 'aiinfra-linux-x64.sigstore.json']) assert.ok(fs.existsSync(path.join(work, f)), f);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('docs/BINARIES.md: the any-release pattern accepts a release tag of binaries.yml and nothing else', () => {
  const m = read('docs/BINARIES.md').match(/--certificate-identity-regexp '([^']+)'/);
  assert.ok(m);
  const re = new RegExp(m[1]), wf = `https://github.com/${REPO}/.github/workflows`;
  assert.match(`${wf}/binaries.yml@refs/tags/v0.8.0`, re);
  for (const bad of [`${wf}/binaries.yml@refs/heads/main`, `${wf}/images.yml@refs/tags/v0.8.0`, `https://github.com/evil/AIInfraTools/.github/workflows/binaries.yml@refs/tags/v1`,
    `https://example.com/?https://github.com/${REPO}/.github/workflows/binaries.yml@refs/tags/v1`])
    assert.doesNotMatch(bad, re, bad);
});
