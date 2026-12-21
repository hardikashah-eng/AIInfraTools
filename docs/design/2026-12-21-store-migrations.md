# Versioned store format with migrations

Date: 2026-12-21. Status: draft PR. Backlog AIT-11 (P0, "Feb: 0.8 enterprise-ready"; roadmap week 7, Upgrades).

## Problem

A fleetops store is a folder of day files that outlives any one release. When a record's shape changes, every store
written before the change holds records the new code reads wrongly, and nothing says so. That has already happened:

- **GPU indexes.** Some adapters wrote `gpu: 0`, others `gpu: "0"`, so one GPU was two. #164 (5b8b2e8) added
  `fleetops-store.json` with a `schema` number and a 1 → 2 migration for this, but as a single function keyed by
  version: no ids, no history, no resume beyond "run it again", no backup, no folder steps, and no way to see the
  pending work without opening the store.
- **The `metric` series field.** The OpenRCA importer as first committed (d603f6f, PR #196) wrote
  `{ t, component, name, family, value, source }`. Merging it with the RCAEval branch (402e38c) renamed `name` to
  `metric`, and `localize.mjs` reads `r.metric`. A store imported with d603f6f's code is format 2 by its manifest and
  still reads as current, but `rca localize`'s change-point ranking skips every such record and the calibrated ranking
  merges a component's series into one. No migration was written.

Enterprises upgrade on their own schedule, from whatever release they run; a release that can silently misread their
history, or that can't tell them what an upgrade will do to their store, doesn't pass an upgrade review.

## Backlog item and goal

AIT-11, "Versioned store schema with migrations". Verification: migration unit tests for each schema version.
Validation: an N-1 → N upgrade on the demo fleet keeps all data. AIT-12 (`aiinfra upgrade --plan` and a Helm upgrade
test from the previous minor) builds on it.

Goal: every store says what format it is; every format change ships as a named, tested migration; an operator can see
exactly what an upgrade will change before it changes anything, run it safely on a large store, and recover if it
stops.

## Goals

- A format version in the store's manifest, with the history of migrations applied.
- An ordered registry of migrations: id, `from` → `to`, the kinds they read, a description and why, a pure idempotent
  per-record transform and/or a per-folder step.
- `fleetops data migrate --plan`: per migration and kind, day files and records that change, and bytes to rewrite.
  Writes nothing. Runnable by agents through MCP.
- `fleetops data migrate --apply`: rewrite only changed day files, each swapped atomically; back up originals by
  default; resumable after a crash; idempotent.
- Refuse a store newer than the code; tell the operator clearly about an older one; refuse a half-migrated one.
- The first migration that wasn't there before is a real one (the `name` → `metric` rename), not a placeholder.
- A read-only `storeStatus(dir)` for AIT-12 to build on.

## Non-goals

- Downgrades. A migration has no inverse; the backup folder is the way back.
- Locking out concurrent writers. The operator stops `fleetops serve` and collectors first (the CLI says so); a
  store-wide lock that every append checks is a separate change.
- `aiinfra upgrade --plan` and the Helm upgrade test (AIT-12).
- Changing the Parquet backend's file layout or the record kinds themselves.

## Design

```mermaid
flowchart TD
  CLI[fleetops CLI / serve] -->|openStore| CM{checkMeta}
  CM -->|newer than SCHEMA| R1[refuse: upgrade fleetops]
  CM -->|migrating, not data migrate| R2[refuse: finish with --apply]
  CM -->|older| N[run, with a note naming the pending migrations]
  CM -->|current| OK[run]
  DM[data migrate] -->|allowMigrating| MA[migrateAll: store, keep/, rollup-N/]
  MA --> M[migrate: for each pending entry of MIGRATIONS]
  M -->|per kind folder| F[folder step]
  M -->|per day file| D[read day, apply record transform, count changes]
  D -->|plan| P[(counts, bytes)]
  D -->|apply and changed| B[copy original to backup once]
  B --> S{day is a file?}
  S -->|JSON lines| J[write day.jsonl.tmp, rename over day.jsonl]
  S -->|Parquet folder| Q[rename day folder to staging, rewrite, move staging to backup]
  J --> MF[manifest: day done]
  Q --> MF
  MF -->|all days| V[manifest: schema = to, history += id, migrating removed]
```

- **Manifest** (`fleetops-store.json`): `schema`, `backend`, `history: [{ id, at }]`, and `migrating: { id, from, to,
  startedAt, backup, done: ["kind/day", …] }` while a migration is part-way. Written to a temporary file and renamed.
- **Registry** (`MIGRATIONS` in `src/migrate.mjs`), checked by `checkRegistry`: versions 1 … N with no gap, one step
  at a time, unique ids, something to do, a description. A test pins the last `to` to `SCHEMA` in `store.mjs`.
- **Migrations shipped:** `0002-gpu-index-strings` (1 → 2, the existing one, now with an id) and
  `0003-metric-series-field` (2 → 3, new). Both keep key order, so migrated lines are byte for byte what the current
  importers write and dedupe still matches a re-import.
- **Reading a day:** the whole file in file order (`readDay`), not a time window: a window query would drop a record
  whose `t` doesn't match its file's day and would sort the file.
- **Dry run of a chain:** a later migration is counted on records as the earlier pending ones would leave them.
- **Resume:** done days are skipped; a Parquet day found in staging is put back before it is redone; stale
  `.jsonl.tmp` files are removed. Because transforms are idempotent, a day redone after a crash between its rename and
  its manifest update changes nothing.
- **Seam for AIT-12:** `storeStatus(dir)` returns the format, the state (`new`, `current`, `older`, `migrating`,
  `newer`) and the pending ids without opening the store or writing anything; `statusNote` turns it into the line the
  CLI prints. `aiinfra upgrade --plan` can call it for the hub's store, and the Helm chart can run
  `fleetops data migrate --apply` as a pre-upgrade job.
- **MCP:** `fleetops data migrate` moves from excluded to `run_command`: its default is the plan, and `--apply` is in
  `RUN_FORBIDDEN`, so an agent can read the upgrade plan and never rewrite the store.

## Alternatives considered

- **Migrate on open.** Transparent, but a read-only command would rewrite a large store without review, and a
  server would do it at start-up under load. Rejected for an explicit `--apply`.
- **Read old formats in place (upcast on read).** No rewrite, but every reader (the localizer, the query catalog, the
  exports, every future command) has to carry every old shape forever. Rejected.
- **A copy of the whole store, then swap the folder.** Simplest to reason about, but doubles disk for a store that may
  be terabytes when only one kind changes. Per-day swaps rewrite only what changes; the backup holds only those files.
- **A version per record or per day file.** Finer-grained, but every reader would branch on it; one version per store,
  with the migration finishing before anything else opens the store, keeps readers simple.

## Testing

`fleetops/tests/migrate.test.mjs`:

- the registry's rules, and each migration's transform: cases, idempotence, key order, records already current;
- N-1 → N and N-2 → N on the demo fleet (`fleetops demo` plus 90 OpenRCA-shaped metric records, written as the older
  format would have): plan counts, nothing written by the plan, every day file byte-identical to the current store's
  after `--apply`, originals in the backup, `data summary` identical, `keep/` migrated, a second `--apply` a no-op, and
  re-importing the same telemetry deduplicated;
- a run stopped after two day files: the store refuses `data summary`, the plan says it is resuming, `--apply`
  finishes it to the same result, and a migration id the code doesn't know can't be continued;
- a Parquet-style store (folder per day) killed in the middle of writing a day: resumed to every record in order, with
  the original day folder as the backup;
- a folder step, `--backup DIR`, `--no-backup`, and the dry run of a chained migration;
- a store newer than the code: refused by three commands with nothing written;
- `storeStatus` on new, legacy (no manifest), current, migrating and newer stores, writing nothing;
- the committed format 2 fixture: planned without being written to; a copy migrated to three series.

`tests/mcp-coverage.test.mjs` checks the plan is runnable and `--apply` refused; `schemas/fleetops.data.migrate` pins
the `--json` plan.

## Risks

- **Concurrent writers.** A collector appending to a day file while it is rewritten loses those appends. Mitigation:
  the CLI says to stop writers; the half-migrated state refuses new opens, but a process already running isn't
  stopped. Follow-up: a lock file checked by `serve` and `append`.
- **Memory.** A day file is read whole; a very large device day on the JSON-lines backend needs its size in memory.
  The Parquet backend, meant for those volumes, reads one day through DuckDB the same way.
- **Parquet untested on DuckDB here.** The swap protocol is tested on a stand-in folder-per-day store; the
  `ParquetStore` `readDay`/`dayPath` are two lines over its existing query and drop calls, but not run in CI without
  `@duckdb/node-api`.
- **Cross-filesystem backup.** `--backup` on another filesystem falls back from rename to copy and delete for Parquet
  days, which isn't atomic; the staging copy stays until the copy completes.

## Follow-ups

- AIT-12: `aiinfra upgrade --plan` reading `storeStatus` for the hub's store and listing chart changes; a Helm
  pre-upgrade job running `data migrate --apply`; CI upgrading N-1 → N with data intact.
- A writer lock, so `serve` refuses to append while a migration runs.
- Run the Parquet path in the CI job that installs DuckDB.
