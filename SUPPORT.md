# Getting help

AIInfraTools is an open-source project (Apache-2.0) run by its maintainers. There is no paid support today. This page
says where to ask, what is supported, and what to include so a question can be answered the first time.

## Where to ask

| You want to | Go to |
| --- | --- |
| Report a bug or a number that looks wrong | A new issue, with [what to include](#what-to-include) |
| Try the tools on your own fleet as a design partner | The **Pilot request** form under New issue. The private questions that follow are in [docs/pilot/INTAKE.md](docs/pilot/INTAKE.md) |
| Report a problem that stops a pilot under way | The **Pilot blocker** form under New issue |
| Report a security problem | Privately, as [SECURITY.md](SECURITY.md#reporting-a-vulnerability) says. Never as a public issue |
| Change the code or the docs | [CONTRIBUTING.md](CONTRIBUTING.md) |

Every issue is public. Before you paste output, replace hostnames, IP addresses, tenant and customer names, prices
and tokens with placeholders. A pilot request can ask for a private channel for the rest.

## What is supported

- **Versions:** the latest release and `main` ([SECURITY.md](SECURITY.md#supported-versions)), on Node.js 22 or
  later (`engines` in `package.json`).
- **What has been checked:** each tool's README says what was tested on synthetic data, on public data and on a real
  cluster, and [docs/RESULTS.md](docs/RESULTS.md) has the results. No outside team has run the tools on its own
  fleet yet, so a result that differs on yours is the report that helps most.
- **Generated files:** the copies under `skills/` are rebuilt from the tools; report a problem against the tool.

## What to include

1. `aiinfra version` (or `npx aiinfra-tools version`) and `node --version`.
2. The operating system and, for anything that touches a cluster, the Kubernetes or Slurm version and the
   accelerators (vendor and model).
3. The exact command and its full output; add `--json` where the command has it.
4. Whether it ran on synthetic, public or your own data, and a small anonymized sample of the input if you can
   share one.

## How issues are handled

There is no response-time commitment. Pilot requests and pilot blockers are read first, because the 2027 roadmap
depends on design partners ([ROADMAP-2027H1.md](docs/product/ROADMAP-2027H1.md#5-26-weekly-chunks)). Whether there
will be a supported or paid edition is an open decision on that roadmap; until then, everything here is the
Apache-2.0 project as is.
