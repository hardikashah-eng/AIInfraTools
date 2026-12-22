# harness-ledger: price Bedrock inference profiles in every geography

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

harness-ledger prices a model call by looking its model id up in the price table (`harness-ledger/src/prices.mjs`,
`priceTable().find`): an exact key, or a key that is a prefix of the id up to a `-`, `@`, `:` or `_`. Before the lookup
it dropped one routing prefix, from a fixed list: `anthropic`, `openai`, `us.anthropic`, `global.anthropic`, `bedrock`
or `vertex_ai`, followed by `.`, `/` or `:`.

Amazon Bedrock names a cross-Region inference profile by a geography in front of the model id: `us.`, `eu.`, `apac.`,
`us-gov.`, `global.` and, more recently, `jp.` and `au.` (Bedrock user guide, "Supported Regions and models for
inference profiles"; from memory, not re-read for this change). Claude Code on Bedrock writes that profile id as the
model in its transcripts, and gateways such as LiteLLM stack their own route in front (`bedrock/us.anthropic.…`,
`bedrock/converse/…`, `gemini/gemini-2.5-pro`). Only the two listed geographies and one prefix were read, so:

- every call of a team on Bedrock outside the US (`eu.anthropic.claude-sonnet-4-5-20250929-v1:0`) was unpriced: the
  report said `cost $0 (0/1 calls priced)` and listed the model to add to `--prices`;
- a LiteLLM id with two prefixes (`bedrock/us.anthropic.…`) was unpriced even for the US profile;
- `gemini/…`, LiteLLM's Google AI Studio route, was unpriced, although `prices.json` holds those models (the weekly
  refresh, `scripts/refresh-prices.mjs`, reads them from LiteLLM's `gemini` provider and stores them without it).

Reproduction on main: one Claude Code line with 1,000 input and 500 output tokens. With the model
`us.anthropic.claude-sonnet-4-5-20250929-v1:0`, `harness-ledger report` gives `cost $0.0105 (1/1 calls priced)`;
with `eu.anthropic.…` it gives `cost $0 (0/1 calls priced)` and `unpriced models: eu.anthropic.…`.

## Fix

`bareModel()` in `prices.mjs` drops routing prefixes one after another (at most five) until none is left:

- provider and gateway routes: `bedrock/converse/`, `bedrock/invoke/`, and `anthropic`, `openai`, `gemini`, `bedrock`,
  `vertex_ai` followed by `.`, `/` or `:` (the old list, plus `gemini` and the two LiteLLM Bedrock modes);
- a Bedrock geography: any 2–6 letter label, with an optional `-xxxx` part (`us-gov`), followed by `.` and only when
  `anthropic.` comes next, so a geography Bedrock adds later is read without a code change.

`find` now tries the id as written first and the bare id second. Before, a price file keyed by
`eu.anthropic.claude-…-v1:0` (what the report's "add them to --prices" hint suggests) matched only because nothing was
stripped from that id; trying the id as written first keeps that price.

## Trade-offs and assumptions

- The geography is matched by shape, not from a list. A label in front of `anthropic.` that is not a geography would
  also be dropped; no model id we know of has that shape.
- A geography is dropped only before `anthropic.`. Bedrock's other providers with profiles (Meta, Amazon, Mistral) are
  not in `prices.json`, so reading them would change nothing today.
- Profile-specific prices are not modelled: Bedrock's geographic and global profiles can be priced differently from the
  first-party API (from memory). The defaults are list prices either way; `--prices` with a full-id key is the way to
  price a profile differently, and it wins.
- Not read: `azure/…` (an Azure deployment name is chosen by the user and need not be the model's name), OpenRouter's
  dotted versions (`anthropic/claude-sonnet-4.5`), and Bedrock ARNs.

## Checked

- `harness-ledger/tests/bedrock-region-prices.test.mjs` (new): all four tests fail on main and pass with the fix.
- `cd harness-ledger && npm test` and `npm run test:coverage`; `node scripts/test-skills.mjs`; `node scripts/schemas.mjs`
  (no `--json` changes); ESLint 9.39.1 on the changed files.
