# `inference shift`: a blank CSV cell is a left-out column

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

`aiinfra inference shift` reads slots and jobs from CSV. The CSV reader keeps a blank cell as `""`, and the
normalizers used `??`, which only falls back on `undefined` and `null`. So a blank cell in an optional column was
read as `Number("") = 0` or `String("") = ""`:

- blank `max_gpus` → 0 → "bad job (… max_gpus > 0)", the run stops;
- blank `speed` → 0 → "bad slot row (… speed > 0)", the run stops;
- blank `sites` → no site patterns → the job matches no slot, and all its work is reported late ("Not enough free
  GPUs") while GPUs sit free;
- blank `pue` → 0 → that site's emissions read as zero, which skews `--objective carbon` and `blend` toward it;
- blank required `hour` → hour 0, and a row without `site` or `name` became the string `"undefined"`.

A mixed CSV, where only some rows cap their width or name their sites, is the natural way to write these files, so
this is reachable without any mistake by the user.

## Fix

One helper in `inference-ops/src/shift.mjs`: the first of a column's names whose value is not `undefined`, `null` or a
blank string, else the default. Every field of a slot or job goes through it. Defaults are unchanged (PUE 1.2, speed
1, no width cap, every site, release 0, free GPUs, price and carbon 0 when the column is absent). Required fields have
no default, so a blank one is `NaN` and the existing validation rejects it.

## Trade-offs

- The fix is local to `shift`. Other inference-ops readers that use `??` on CSV fields (for example `lora`'s `rank`)
  may have the same pattern; they are left for their own change so this one stays small and reviewable.
- A blank required cell now errors instead of silently becoming 0 or `"undefined"`. A file that relied on that
  (a row with no `site`) now fails loudly; that is the intent.
- Price and carbon still default to 0 when their column is absent, as before; changing that is a separate decision.
