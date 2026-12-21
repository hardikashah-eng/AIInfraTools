# Pilot requests, SUPPORT.md and the pilot intake

Date: 2026-12-21. Status: draft PR. Backlog AIT-05 (P1, "Jan: Focus and trust, part 1"); roadmap week 3, "Repo:
'pilot' issue template + `SUPPORT.md`", done when "a pilot intake form exists"
([ROADMAP-2027H1.md](../product/ROADMAP-2027H1.md#5-26-weekly-chunks)).

## Problem

The roadmap's proof theme needs two or three design partners, and its first section counts zero outside issues. A
neocloud ops lead or an enterprise platform team that finds the repository today has nowhere to say "we'd like to
try this on our fleet": there are no issue templates, no `SUPPORT.md`, and nothing that says what to share or what
not to share in public. The first conversation then goes on questions a form could have answered (which vendors,
how big, air-gapped or not), and a partner may post details in a public issue that they should not have.

Once a pilot runs, its problems arrive as blank issues without the version, the command or whether the data was
synthetic, which is what the "fix week" in roadmap week 21 depends on.

## Goal

A partner can ask for a pilot, and report a problem during one, without asking how; nothing in the public path asks
for anything confidential; and the maintainers have the private questions ready for the first call.

## Goals

- A **Pilot request** issue form: the offering, role, vendors, scale, orchestration, stack, what the pilot may read,
  constraints, success in their words, timeline, and a required "nothing confidential here" box with an optional
  "arrange a private channel" box.
- A **Pilot blocker** issue form: tool, version, environment, command and output, expected result, the data it ran on,
  impact.
- `SUPPORT.md`: where to ask, what is supported, what to include, how issues are handled, no paid support.
- `docs/pilot/INTAKE.md`: the private intake questions, each kind of data mapped to the tool that reads it.
- Tests that hold the forms to GitHub's schema rules and keep them in step with the roadmap, the accelerator catalog
  and the tool list.
- Zero bytes added to the npm package apart from the changelog entry.

## Non-goals

- The pilot plan, data checklist and success metrics (AIT-24 and AIT-29, roadmap weeks 15 and 20).
- A private intake channel (an email address or a form service): that is a maintainer decision, not code.
- Response-time promises: nothing in the repository sources one, so `SUPPORT.md` makes none.
- Bug-report and feature-request forms for everyone. Blank issues stay on; general forms can follow if issues show
  they are needed.

## Design

```mermaid
flowchart LR
  P[Prospective partner] -->|New issue| C{Issue chooser<br/>config.yml}
  C -->|Pilot request form<br/>public, nothing confidential| R[Issue labelled pilot]
  C -->|Pilot blocker form| B[Issue labelled pilot]
  C -->|contact link| S[Private security report]
  C -->|contact link| H[SUPPORT.md]
  R -->|asks for a private channel| M[Maintainer replies]
  M --> I[docs/pilot/INTAKE.md<br/>filled privately]
  I --> K[Pilot scope<br/>pilot kit: AIT-29]
  T[tests/support.test.mjs] -.checks.-> C
  T -.offerings.-> RM[ROADMAP-2027H1.md]
  T -.vendors.-> A[accelerators.js]
  T -.tools.-> PK[package.json files]
```

- **Where files live.** `.github/ISSUE_TEMPLATE/` holds the forms and `config.yml`. `SUPPORT.md` is at the root, one
  of the three places GitHub looks (root, `docs`, `.github`), and GitHub links it when someone opens an issue
  ([GitHub docs](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/adding-support-resources-to-your-project)).
  The root is where people look first, and `package.json` `files` lists what ships, so a root file is not packed.
  The intake is under `docs/pilot/`, also not packed.
- **Public versus private.** Every issue is public, so the request form asks only coarse facts (vendor names, a size
  bucket, a yes or no on constraints) and links the intake for the rest. A required checkbox confirms nothing
  confidential was posted.
- **Offerings, vendors and tools come from the repository.** The request form's offerings are the two in the
  roadmap's "Two offerings" table; its vendors are the vendors in `inference-sizer/src/accelerators.js`; the blocker
  form's tools are the tool folders the package ships. The test reads each of those, so adding a vendor or a tool
  without updating the form fails CI.
- **Blank issues stay on.** Without a `config.yml`, GitHub offers a blank issue; `blank_issues_enabled: true` keeps
  that, so nobody who could open an issue before loses the option
  ([GitHub docs](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/configuring-issue-templates-for-your-repository)).
- **Security reports** keep going to private vulnerability reporting, the route `SECURITY.md` already gives; the
  chooser and the blocker form link it.
- **Checks.** GitHub validates a form only when the chooser renders it, after merge. `tests/support.test.mjs`
  applies the documented rules first: permitted top-level, block, attribute and validation keys per type; non-empty
  name, description and labels; ids of letters, digits, `-` and `_`, unique; labels unique after normalising; at
  least one input field; dropdown options non-empty, unique, strings, never `None`; a `default` that indexes an
  option; checkbox options with `label` and `required` only; unquoted `yes`, `no`, `on`, `off` flagged
  ([form schema](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-githubs-form-schema),
  [common errors](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/common-validation-errors-when-creating-issue-forms)).
  A second test feeds the checker one broken form per rule, so the checker itself is tested. The YAML is read with
  gpu-health's YAML subset, so no dependency is added; the forms keep to block maps, lists and `|` blocks.

## Alternatives considered

- **Markdown issue templates** (`.md` with front matter): no required fields and no dropdowns, so the "nothing
  confidential" confirmation could not be required, and answers would come back in whatever shape people typed.
- **One form for request and blocker:** the two have different readers (a prospect versus a team already running
  it) and different required fields; one form would ask the prospect for a version and a command.
- **An external form service (Google Forms, Typeform) for the intake:** private by default, but it puts partner data
  in a third party the project does not control and needs an account decision. The Markdown intake works with any
  channel the maintainer and partner choose. A service can replace it later without changing the issue forms.
- **`SUPPORT.md` in `.github/`:** also recognised by GitHub, but less visible in a checkout, and the root already
  holds `SECURITY.md` and `CONTRIBUTING.md`.
- **A real YAML parser as a dev dependency:** more faithful, but the root tests run with no install
  (CONTRIBUTING: Node stdlib only). The forms were cross-checked once with PyYAML instead (identical result).

## Testing

- `node --test tests/support.test.mjs`: the forms against the schema rules; the checker against one broken form per
  rule; `config.yml`; links and anchors in `SUPPORT.md` and the intake; absolute repository links in the forms and
  the chooser point at files that exist; offerings, vendors and tools in step; `npm pack --dry-run` lists none of the
  new files.
- Root suites (`npm test`), including docs, site, package, MCP and schemas.
- ESLint 9 with the repository's rules: zero problems.
- One-off: PyYAML 6.0.3 parses all three files to the same object as gpu-health's subset.

## Risks

- **GitHub may reject something the checker allows.** The rules are taken from GitHub's docs, which do not list
  every forbidden label word (they give "Password" as one example). Mitigation: open the chooser after merge; the
  first render is the real check.
- **The `pilot` label may not exist yet.** "If a label does not already exist in the repository, it will not be
  automatically added to the issue"
  ([issue form syntax](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms)),
  so until a maintainer creates `pilot`, issues arrive unlabelled.
- **Private vulnerability reporting must be on** for the security link to work. `SECURITY.md` already assumes it is.
- **Public posting.** A partner may still paste confidential details; the form warns twice and requires the
  confirmation box, but cannot stop it. Maintainers can edit or delete such an issue.

## Trade-offs and assumptions

- Kept to what the backlog item asks: two forms, `SUPPORT.md`, the intake. No general bug or feature forms.
- The scale buckets (fewer than 64 accelerators up to 4,096 or more) are question ranges, not claims about any
  market: powers of two, chosen by hand, and free to change.
- `SUPPORT.md` says pilot issues are read first and that there is no response-time commitment or paid support. Both
  are statements a maintainer should confirm.
- The intake says nothing from a partner's fleet is published without their agreement, matching AIT-30's validation
  ("partner agrees the entry is accurate"). That is a commitment on the maintainers' behalf.
- The intake is Markdown to be copied, so answers come back in whatever channel is agreed; there is no structured
  store of intakes.

## Follow-ups

- Create the `pilot` label; turn on Discussions if questions start arriving as issues.
- Decide the private channel for intakes (an address, or a form service) and name it in `SUPPORT.md`.
- After merge, open New issue and check both forms render; record the result in the PR.
- AIT-03 and AIT-04 persona pages link the pilot request form; AIT-29 turns the intake into the pilot kit.
