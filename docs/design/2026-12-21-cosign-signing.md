# Signed images and binaries (cosign, keyless)

Date: 2026-12-21. Status: draft PR. Backlog AIT-09 (P0, "Jan: Focus and trust, part 1"); roadmap week 6, "Supply
chain" ([ROADMAP-2027H1.md](../product/ROADMAP-2027H1.md)).

## Problem

AIInfraTools ships two things people run with privileges: container images (`ghcr.io/hardikashah-eng/aiinfratools-*`,
installed by the Helm chart, Terraform and `up.sh` into clusters) and single-file `aiinfra` binaries attached to each
release. Today a user can check that a binary matches `SHA256SUMS`, but `SHA256SUMS` sits on the same release page as
the binary, so anyone who can replace one can replace both. Images carry nothing at all beyond their tag. An
enterprise security review asks "how do I know this came from your CI?", and today the honest answer is "you trust
the GitHub release page and ghcr.io".

## Backlog item and goal

AIT-09: "Sign images and binaries with cosign". Verification: `cosign verify` runs in the release workflow.
Validation: the verify steps in BINARIES.md work on a clean machine.

Goal: every published image and release binary is signed by this repository's own workflow, each workflow proves its
own signatures verify before the run passes, and a user can check either with one copy-paste command that names the
exact identity to trust.

## Goals

- Keyless signing (Sigstore: Fulcio certificate for the job's GitHub OIDC identity, Rekor transparency log). No key
  to store, rotate or leak.
- Images signed by digest after the push, on `main` and on release tags; binaries and `SHA256SUMS` signed on release
  tags, one `<file>.sigstore.json` bundle per file, uploaded with the release.
- A verify step in the same job, with the issuer `https://token.actions.githubusercontent.com` and an identity scoped to
  this repository's workflow file and ref; a failure fails the run (before upload, for binaries).
- `id-token: write` only on the jobs that sign; nothing signed on `pull_request`.
- Copy-paste verify commands in [BINARIES.md](../BINARIES.md#verify-a-download) and
  [DEPLOY.md](../DEPLOY.md#verify-an-image), and CI that runs the BINARIES.md block itself on a fresh runner.
- Tests that fail when the workflows lose a step, an ordering, a permission or a condition, or when the docs and
  workflows disagree on the identity.

## Non-goals

- SBOM (CycloneDX) and SLSA provenance: AIT-10, next. This change leaves room for them: they are `cosign attest` /
  `attest-blob` in the same jobs, with the same identity and the same installer step.
- Apple Developer ID and Windows Authenticode signing. They need paid certificates held as secrets, and they answer a
  different question (will the OS run it), so Gatekeeper and SmartScreen still warn.
- Signing the npm package: it is already published with npm provenance (`npm publish --provenance` in release.yml).
- Enforcing signatures in clusters (a policy-controller or Kyverno policy in the chart). DEPLOY.md says it can be
  done; shipping a policy is a follow-up.
- Air-gapped verification. `aiinfra airgap` mirrors images but not their signatures; see follow-ups.

## Design

```mermaid
flowchart TB
  subgraph images.yml [images.yml, push to main or v* tag]
    B[build-push-action: push, output digest] --> S1[cosign sign --yes IMAGE@DIGEST]
    S1 --> V1[cosign verify IMAGE@DIGEST: identity regexp images.yml on main or v*, issuer GitHub]
    V1 -->|tag push| V2[cosign verify IMAGE:VERSION, as DEPLOY.md says]
  end
  subgraph binaries.yml [binaries.yml, v* tag]
    BB[build matrix: 4 binaries + .sha256, no OIDC token] --> R[release job, id-token: write]
    R --> C[SHA256SUMS, sha256sum -c]
    C --> S2[cosign sign-blob --yes --bundle f.sigstore.json, every binary and SHA256SUMS]
    S2 --> V3[cosign verify-blob: identity = binaries.yml at this tag]
    V3 --> U[gh release upload: binaries, SHA256SUMS, *.sigstore.json]
    U --> VJ[verify job, fresh runner, contents: read]
    VJ --> D[run docs/BINARIES.md's marked block with TAG set: curl from the release, verify-blob, sha256sum -c]
  end
  F[(Fulcio)] -.certificate.-> S1 & S2
  S1 & S2 -.entry.-> RK[(Rekor)]
```

**Installer.** `sigstore/cosign-installer@v4.1.4`, pinned to an exact release tag. The repository pins actions by tag
(`actions/checkout@v5`), so this follows the convention, with an exact version rather than a moving major because this
action decides which cosign signs releases. The installer pins the cosign version it installs, so the cosign version
changes only when the installer is upgraded. A test requires every use to name the same exact version.

**Images.** `docker/build-push-action` gets `id: build` and its `digest` output is signed (`cosign sign --yes
ghcr.io/OWNER/NAME@DIGEST`). Signing the digest, not a tag, means the signature can't be moved to another image by
retagging; the digest is the multi-platform index, which names both architectures' manifests. cosign uses the
`docker/login-action` credentials already in the job. The verify step builds the identity pattern from
`$GITHUB_REPOSITORY` (dots escaped), so it reads
`^https://github\.com/hardikashah-eng/AIInfraTools/\.github/workflows/images\.yml@refs/(heads/main|tags/v[0-9][^/]*)$`
here and still works in a fork's own run. On a tag it also verifies `IMAGE:VERSION`, the command DEPLOY.md gives.
It does not verify `main` or `latest` by tag: those move, and a newer run could have pushed but not yet signed.

The job keeps one `build` job with job-level `packages: write` and `id-token: write`. It runs on pull requests too, but
every cosign step has `if: github.event_name == 'push'`, and a pull request from a fork gets no OIDC token anyway.
Splitting signing into a second job would need the matrix's digests passed between jobs (matrix outputs overwrite each
other) for no gain in what a pull request can do.

**Binaries.** The `release` job (tags only) already downloads the four binaries and builds `SHA256SUMS`. It now checks
the sums, signs each binary and `SHA256SUMS` with `cosign sign-blob --yes --bundle FILE.sigstore.json FILE`, verifies
each bundle with `--certificate-identity` set to exactly
`$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/.github/workflows/binaries.yml@$GITHUB_REF` (this run's workflow and tag), and
only then uploads, bundles included. A bundle holds the signature, the certificate and the Rekor inclusion proof in one
file, which is the format current cosign writes and reads by default; one file per binary is simpler for users than a
`.sig` and a `.pem`. `SHA256SUMS` is signed too, so one verification covers every file through the checksum list.

**The documented steps, tested.** The roadmap's acceptance is that BINARIES.md's verify instructions pass in CI. The
block after `<!-- ci:verify-binaries -->` in BINARIES.md is the one users copy. A new `verify` job (after `release`,
`contents: read`, no OIDC token, a sparse checkout of that one file) extracts the block with awk, sets its `TAG=` line
to the release, and runs it in an empty folder: it downloads from the public release URLs with curl and runs
`cosign verify-blob` twice and `sha256sum -c`. A failure there fails the release's Binaries run after upload; the
assets are then public but the run is red, which is the signal to pull the release.

**Tests.** `tests/supply-chain.test.mjs` (part of `npm test`, so it runs on every pull request through the Package
workflow) reads the workflows as text, job by job and step by step, because the root has no YAML parser and must stay
dependency-free. It checks: the installer version; the images job's permissions, step order and push-only conditions;
that the images identity pattern (evaluated with bash from the workflow's own line) accepts this repository's
images.yml on main and release tags and refuses other refs, workflows, repositories and look-alike hosts, and that
DEPLOY.md's command passes it; the binaries jobs' permissions (only `release` has `id-token`), tag-only condition, sign,
verify and upload order, and that bundles and `SHA256SUMS` are signed and uploaded; and BINARIES.md's block, extracted
with the workflow's own awk and sed and run under `bash -euo pipefail` with stand-in `curl`, `cosign` and `sha256sum`:
it downloads what it verifies, verifies the checksum list before using it, and passes exactly the identity the release
job signs with. Mutating any of these (dropping a condition, adding `id-token` to the build job, changing the docs'
identity, dropping the bundles from the upload, widening the pattern) fails a test.

## Alternatives

- **A long-lived cosign key pair in repository secrets.** Works offline, but the key can leak, must be rotated, and a
  leaked key signs anything. Keyless ties each signature to a workflow run and logs it publicly.
- **GitHub artifact attestations (`actions/attest-build-provenance`).** Also Sigstore-based and a good fit for AIT-10's
  provenance, but verification uses `gh attestation verify`, which needs the GitHub CLI and API access. cosign is what
  policy controllers and air-gapped tooling already speak. AIT-10 can add attestations beside these signatures.
- **Detached `.sig` and `.pem` per file.** Older cosign output; two files per binary, and the Rekor proof isn't
  carried with them. The bundle is what current cosign defaults to.
- **Sign only on release tags, not main.** `main` images are what the chart's `image.tag: main` and the kind test use;
  signing them costs a few seconds and gives the same guarantee to people tracking main.
- **Verify the images in release.yml.** The images and binaries are built by separate workflows on the same tag, and
  release.yml finishes first; it would have to poll the others. Verifying in the job that signed, plus the post-release
  verify job for binaries, keeps each check next to what it checks.

## Testing

- `node --test tests/supply-chain.test.mjs`: 6 tests pass; five mutations of the workflows and docs each fail it.
- `node --test tests/release.test.mjs tests/binary.test.mjs tests/docs.test.mjs tests/deploy.test.mjs`: unchanged, pass.
- Every workflow file parses with PyYAML; the permissions per job read back as intended.
- ESLint 9.39.1 recommended rules on the new test file: clean.
- Not run: cosign itself (not installed here). Signing, the Rekor upload, ghcr.io's handling of the signature and the
  post-release verify job can only be proven by a real push to main and a real release tag.

## Risks

- **First real run.** Nothing here has talked to Fulcio, Rekor or ghcr.io. A wrong flag or a registry quirk shows up
  on the first push to main (images) and the first tag (binaries). The images run fails visibly; the binaries run fails
  before upload, except for the post-release verify job, which runs after it.
- **cosign version drift.** Newer cosign may change defaults (the bundle format and how image signatures are stored
  have changed across 2.x and 3.x). The installer is pinned to an exact version and verification runs in the same job,
  so a mismatch fails CI rather than shipping unverifiable signatures. Users need cosign 3 or later; the docs say so.
- **Public transparency log.** Each signature records the repository, workflow and ref in Rekor, publicly. The
  repository is public, so nothing new is disclosed; a private fork would disclose its name.
- **Sigstore outage.** Signing needs Fulcio and Rekor; if they are down, the release's binaries are not uploaded and
  the image runs fail. Re-running the workflow is the fix.
- **Identity in docs is hard-coded** to `hardikashah-eng/AIInfraTools`. If the repository is renamed or moves, the docs,
  the identity and old signatures disagree; the tests catch the docs and workflows drifting apart, not a rename.

## Follow-ups

- AIT-10: CycloneDX SBOM per image and binary, and SLSA provenance, as cosign attestations (or GitHub attestations)
  from the same jobs.
- `aiinfra airgap`: copy signatures with the images (`cosign save`/`load` or `cosign copy`) and verify on the private
  side, and put the verify commands in `SECURITY-SHEET.md`.
- An optional policy in the chart (Sigstore policy-controller `ClusterImagePolicy` or a Kyverno `verifyImages` rule)
  with this identity and issuer.
- Pin actions by full commit SHA across all workflows (with Dependabot to bump them), the stronger form the OpenSSF
  Scorecard asks for.
- Verify on macOS and Windows runners in the post-release job.
- A short "Supply chain" paragraph in SECURITY.md, once the open OIDC change to that file has merged.
