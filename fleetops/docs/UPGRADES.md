# Upgrading a store

A fleetops store keeps its records as plain files (see [DATA-LAYER.md](DATA-LAYER.md)). When a release changes the
shape of a record kind, stores written by older releases are brought forward by a migration. This page says how the
format is recorded, what each migration does, and how to run one safely.

## The format version

`<store>/fleetops-store.json` is the store's manifest:

```json
{
 "schema": 3,
 "backend": "jsonl",
 "history": [{ "id": "0003-metric-series-field", "at": "2026-12-21T06:40:12.000Z" }],
 "migratedAt": "2026-12-21T06:40:12.000Z"
}
```

| Field | Meaning |
|---|---|
| `schema` | the store's format version. Files with no manifest are format 1 (0.7.0 and earlier); a new, empty store starts at the current format |
| `backend` | `jsonl` or `parquet`, chosen when the store was created |
| `history` | the migrations applied to this store, in order, with when |
| `migrating` | present only while a migration is part-way: its id, start time, backup folder and the day files done |

The manifest is written beside itself and renamed into place, so a crash leaves the old manifest or the new one.

## What each command does with a store's format

| Store | Every command | `fleetops data migrate` |
|---|---|---|
| current | runs | "nothing to do" |
| older | runs, with a note on stderr naming the pending migrations | `--plan` shows them, `--apply` runs them |
| part-way through a migration | refuses: its day files are in two formats | `--plan` shows what is left, `--apply` finishes it |
| newer than this fleetops | refuses ("upgrade fleetops"); nothing is written | refuses |

`keep/` and `rollup-N/` (see [SCALE.md](SCALE.md)) are stores of their own, each with its own manifest. `data migrate`
migrates them with the store.

## Migrations

| Id | Format | Kinds | What changes | Why |
|---|---|---|---|---|
| `0002-gpu-index-strings` | 1 → 2 | device, log, health, placement, job | `gpu` (and `devices[].gpu`) become strings | some adapters wrote numbers, so `"0"` and `0` were two GPUs (#164, 5b8b2e8) |
| `0003-metric-series-field` | 2 → 3 | metric | the series field `name` becomes `metric`, in the same key position | the OpenRCA importer as first committed (d603f6f, #196) wrote `{ component, name, family, value }`; the merge with RCAEval (402e38c) settled on `metric`. Without the migration, `rca localize`'s change-point ranking skips those records and the calibrated ranking merges a component's series into one |

Each migration is an entry in `MIGRATIONS` in `src/migrate.mjs`: an id, `from` → `to`, the kinds it reads, a
description and why it exists, and a pure per-record transform (`record`) and/or a per-folder step (`folder`, run once
per kind folder). Every transform is idempotent: a record already in the new format comes back unchanged.

## Running a migration

```bash
fleetops data migrate --plan --store fleet-data          # dry run: nothing is written
fleetops data migrate --apply --store fleet-data         # originals to fleet-data/.migrate-backup/format-N/
fleetops data migrate --apply --backup /mnt/bk --store fleet-data
fleetops data migrate --apply --no-backup --store fleet-data
```

`--plan` (also the default) lists, per migration and kind, how many day files and records would change and the size
of the files that would be rewritten (that is also what the backup will take). `--json` gives the same as data
(`schemas/fleetops.data.migrate.schema.json`). Agents can run the plan through the MCP server's `run_command`;
`--apply` is refused there, so only an operator changes a store.

`--apply`:

1. Stop `fleetops serve`, collectors and anything else writing to the store. A write that lands in a day file while
   that day is rewritten is lost; nothing locks the store against another process.
2. Copies the manifest, then each day file that changes, to the backup folder before rewriting it. A later migration
   in the same run keeps the first copy, so the backup holds the files as they were before the run.
3. Rewrites only the day files with records that change:
   - JSON lines: the new day is written to `<day>.jsonl.tmp` and renamed over `<day>.jsonl` (atomic on one
     filesystem). Records keep their order in the file and their key order, so re-importing the same data after the
     upgrade is still deduplicated against them.
   - Parquet: the day folder (`day=YYYY-MM-DD/`) is moved aside to `.migrate-staging/` in one rename, written again,
     and the old folder goes to the backup (or is deleted with `--no-backup`).
4. Records each finished day in the manifest. If the run stops (a crash, a full disk, Ctrl-C), the store refuses
   other commands until `fleetops data migrate --apply` is run again: it skips the days already done, puts back a
   Parquet day that was moved aside but not fully rewritten, clears half-written `.jsonl.tmp` files, and goes on.
5. Sets the format, appends each migration to `history` and removes `migrating`.

Check the store (`fleetops data summary`, a query you know the answer to), then delete the backup folder.

## What is validated

- Each migration's transform, including idempotence and key order (`tests/migrate.test.mjs`).
- The demo fleet (`fleetops demo`, plus 90 OpenRCA-shaped metric records) written as format 1 and as format 2, then
  migrated with the CLI: every day file is byte for byte what the current code writes, the backup holds every
  original, the summary (counts, time ranges, sources) matches, and a second `--apply` changes nothing.
- A committed format 2 store (`tests/fixtures/store-format-2/`, the shape d603f6f wrote) planned without being
  written to and, as a copy, migrated.
- A run stopped after two day files, and one killed in the middle of writing a Parquet-style day folder, both
  resumed to the same result.
- A store newer than the code refused by `data summary`, `data migrate --plan` and `--apply`, with its files and
  manifest unchanged.

Not validated yet: the Parquet backend itself (the tests use a stand-in store with the same folder-per-day layout,
because DuckDB is an optional dependency), a store from a real fleet, and a Helm upgrade from the previous minor
release (AIT-12).
