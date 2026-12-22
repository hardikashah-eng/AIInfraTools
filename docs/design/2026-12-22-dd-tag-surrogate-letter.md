# Datadog tags: whole characters at the 200 cut, and a letter first

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops data export datadog` writes each tag through `ddTag(key, value)` in `fleetops/src/findings-metrics.mjs`:
lower case, every character that is not a letter, digit or one of `_ - : . /` to `_`, runs of `_` collapsed, leading
and trailing `_` dropped, then `s.slice(0, 200)`. Datadog's tagging page
(https://docs.datadoghq.com/getting_started/tagging/, read 2026-12-22) says tags "can be up to 200 characters long",
that "all Unicode letters are supported", and that tag strings "must start with a letter".

Two ways the written tags broke those rules:

1. **A cut through a surrogate pair.** `\p{L}` keeps letters outside the Basic Multilingual Plane, such as CJK
   Extension B characters used in Japanese names (𠮷, U+20BB7). In a JavaScript string each is two UTF-16 code units,
   and `slice` counts code units, so a tag longer than 200 units whose 200th unit is the first half of such a pair kept
   that half alone. `JSON.stringify` writes a lone surrogate as the escape `\udXXX`, which is no character: Datadog
   receives an invalid tag (a UTF-8 decoder turns it into U+FFFD or rejects it). Reproduction on main:
   `ddTag('entity_id', 'a' + '𠮷'.repeat(150))` is 200 units and ends in `\ud842`.
2. **A tag that starts with a digit or punctuation.** fleetops' own keys (`source`, `command`, `severity`,
   `entity_type`, `entity_id`) start with letters, but `--tags` keys are the user's: `--tags 9gpu:x` or `-env:prod`
   were written as given, and `__:x` came out as `:x`. Datadog notes that tags starting with a digit "may not work
   consistently across all products".

## Fix

- After the 200-unit cut, drop a trailing high surrogate (0xD800–0xDBFF). The tag stays at most 200 UTF-16 code units,
  so at most 200 characters however Datadog counts them; it loses only the half character.
- If the normalized tag does not start with a letter (`\p{L}`), throw
  `--tags: "9gpu:x" is "9gpu:x" as a Datadog tag, which must start with a letter`. `toDatadog` builds every tag before
  `writeFindingsMetrics` writes the file, so nothing is written. The OTLP export does not use `ddTag` and still takes
  the key as a resource attribute.

ASCII tags and tags of BMP letters (CJK, Thai, accented Latin) come out exactly as before. No `--json` changes.

## Trade-offs and assumptions

- **Refuse, not rewrite, a key that would not start with a letter.** Dropping the leading characters (`9gpu` → `gpu`)
  or prefixing one would silently change the key a dashboard filters on; an error names the entry and the user picks
  the key. The cost: an export that used to write a file now exits 1 for such a key. Datadog's own normalizer may drop
  leading non-letters (from memory of the Agent's trace normalizer, not checked against the metrics intake), which
  would make the rewrite "what Datadog stores"; the error is the safer reading while that is unchecked.
- **Count in UTF-16 code units, not code points.** A tag made only of astral letters keeps 100 of them rather
  than 200. Counting code points would keep more, but whether the intake counts code points, UTF-16 units or bytes is
  not documented; a cut of at most 200 units is within the limit under the first two readings, and is what the code
  already did for every other tag.
- **Not changed:** combining marks (`\p{M}`, such as Devanagari vowel signs) still become `_`, and `toLowerCase` can
  lengthen a character (`İ` → `i` + U+0307, then `_`). Whether Datadog keeps marks is not stated on the tagging page,
  so both are left for a separate change with a source.

## Checked

`fleetops/tests/findings-metrics-dd-tag-letters.test.mjs` (4 tests, all fail on main): the cut on odd and even
splits, ASCII unchanged; per-entity payloads with an astral entity id and an astral `--tags` value hold no `\udXXX`
escape; keys `9gpu`, `__`, `-env`, `.k` refused, `環境`, `_env`, `𠮷` accepted; the CLI exits non-zero, names the entry
and writes no file, while `otel-metrics` still takes the key.

Not checked: a post to a live Datadog intake.
