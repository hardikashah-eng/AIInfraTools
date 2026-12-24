# `aiinfra inference`: JSON and YAML files with a byte order mark

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

Every `aiinfra inference` command reads its input files through `readText` in `inference-ops/src/cli.mjs`, which was
`fs.readFileSync(f, 'utf8')`. Node keeps a leading UTF-8 byte order mark (EF BB BF) as U+FEFF in the string. Windows
PowerShell 5.1 writes one with `-Encoding UTF8` (`Out-File`, `Set-Content`), and Notepad offers "UTF-8 with BOM"
(both from memory; the same sources as [2026-12-22-json-bom.md](2026-12-22-json-bom.md), which fixed this for
`aiinfra hybrid`). Two things then broke:

- `.json` inputs go to `JSON.parse(readText(f))` (`bom --advisories`, `keys --keys/--teams`, `retire --catalog`, a
  `.json` `--config`, `--policy`, `--fleet`, `--sites` or `--options`). ECMA-262's `JSON.parse` does not skip U+FEFF,
  so the command stopped with `Unexpected token '﻿', "﻿{…" is not valid JSON`, exit 1. RFC 8259 section 8.1 lets a
  parser ignore the mark (from memory).
- YAML inputs go to `parseYaml`, which takes each line's indent from `body.search(/\S/)`. In JavaScript regular
  expressions `\s` matches U+FEFF, so the first line got an indent of 1 and every later top-level key an indent of 0:
  `YAML line N: unexpected indentation`, exit 1 (exit 2 in `probes`, which reports it as a usage error). A file that
  begins with a comment line was not affected, which is why the shipped examples never showed it.

Reproduced on main (c866c75) by copying `inference-ops/examples/` with the leading comment lines removed and EF BB BF
prepended to every `.yaml`, `.json`, `.args`, `.prom` and `.jsonl` file, then running each `examples/*.sh`: `bom`,
`cuda-preflight`, `drift`, `dynamo-preflight`, `evidence`, `exit`, `keys`, `lmcache-preflight`, `policy`, `probes`,
`residency`, `retire`, `spill`, `survive`, `trtllm-preflight` and `vllm-preflight` stopped with one of the two errors;
with the fix every script runs as it does without the mark.

CSV and JSON lines were already fine: `parseRecords` trims the text and `parseCsv` trims header names, and
`String.prototype.trim` removes U+FEFF.

## Fix

- `stripBom` (exported from `inference-ops/src/cli.mjs`) drops one leading U+FEFF and returns anything else unchanged.
- `readText` returns the file (or stdin for `-`) through `stripBom`, so every command's JSON and YAML read the same with
  or without the mark.
- `parseYaml` strips it too, because `aiinfra review`, `aiinfra kube-preflight` and fleetops' disagg adapter call it on
  text they read themselves.

`cli.mjs` is not bundled into any committed `dist/` page. The skills that copy it (fleet-query, fleetops,
hybrid-path-doctor) are regenerated with `node scripts/build-skills.mjs`.

## Tests

`inference-ops/tests/byte-order-mark.test.mjs` writes the examples for `bom`, `residency`, `keys`, `exit` and `survive`
twice, with and without a mark, starting with a key, and checks that each command's `--json` output and exit status are
the same; plus unit tests of `stripBom` (one mark only, never one in the middle) and of `parseYaml` on a key-first
document. On main the five CLI tests fail with the errors above.

## Trade-offs and assumptions

- Only one leading mark is removed, as in the hybrid-tracing fix: a second one, or one in the middle, is left for the
  parser to judge.
- UTF-16 files (Windows PowerShell 5.1's default for `>` and `Out-File`) are still not decoded; they fail as before.
- `evidence verify` reads the manifests it wrote itself with `fs.readFileSync` and hashes raw bytes; that path is
  unchanged on purpose, since a hash must cover the file as stored.
- `readText` now changes what it returns for a file with a mark. Nothing in the repository hashes or byte-compares its
  result (checked with `grep -rn readText inference-ops/src`).
