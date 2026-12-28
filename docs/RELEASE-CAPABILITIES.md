# Release-specific capabilities

A Marketplace listing or installation guide should describe the exact release tag, not the features on main.
This is a deliberately narrow release receipt for the action and FOCUS importer; it is not an exhaustive feature inventory.

| Capability | Published v0.8.1 | Current development main |
|---|---|---|
| Composite action, credential-free assessment | Present; no external consumer run attested here | Present |
| YAML args with backslash-newline continuation | Not supported correctly; use single-line args | Parser corrected in [#399](https://github.com/hardikashah-eng/AIInfraTools/pull/399) |
| FOCUS provider GPU-hour billing import | Not included | Added in [#327](https://github.com/hardikashah-eng/AIInfraTools/pull/327), not a claim of validated customer billing |
| Hosted clean-consumer release smoke | Not attested | Require a candidate run before publication |

Published source: [v0.8.1 at 09a54f7](https://github.com/hardikashah-eng/AIInfraTools/tree/09a54f7a69de57dfc5286c9edb3e50dcb63d0d0d).
Development comparison: [main snapshot d612e60](https://github.com/hardikashah-eng/AIInfraTools/tree/d612e6063609980590583bd1886736246b50a628).

Before listing a new release, pin the candidate commit, run the clean-consumer workflow, and record the run URL
and exact commit. Require the default demo and stable prompt to succeed, an intentionally unstable multiline
prompt to fail with the original command exit code 3 and a useful report, and all three report files to remain
independent. The existing v0.8.1 tag is not changed. Do not infer Marketplace approval or live provider
validation from local tests.
