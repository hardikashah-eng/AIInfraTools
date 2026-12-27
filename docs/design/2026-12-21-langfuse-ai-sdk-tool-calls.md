# harness-ledger: Langfuse tool calls in the Vercel AI SDK shape

Date: 2026-12-21. Status: draft PR.

## Problem

The Langfuse importer (`harness-ledger/src/importers.mjs`, `langfuse`) reads the tool calls a GENERATION asked for
from `output.tool_calls` or `output.toolCalls`, but only with OpenAI's keys: `id`, `name` or `function.name`, and
`arguments` or `function.arguments`. A tool call in the Vercel AI SDK's shape uses other keys: AI SDK 4's `ToolCall`
is `{ toolCallId, toolName, args }` and AI SDK 5's tool-call part is `{ type: 'tool-call', toolCallId, toolName,
input }` (ai-sdk.dev, `generateText` result `toolCalls`). For those calls the importer recorded `name: undefined`,
`id: undefined` and `argHash = hash(null)`.

Effects downstream:

- `waste.mjs` repeat detection compares `name` and `argHash`. `undefined === undefined` and every call has the same
  hash, so any two AI SDK tool calls within 25 calls of each other were reported as `repeated-tool-call`, with a
  cost taken from the call's output share and result size. Every session with more than one tool call got false
  findings, and the real repeats could not be told from them.
- A TOOL observation attaches to its generation's call by name; with no name it never matched, so it was added as
  a second call, and the nameless one kept no result size.
- The `unused-tools` check saw `undefined` as the only tool used, so tools the session did call were listed as
  never used when the generation also carried its tool definitions.
- An entry that was `null` in the array threw a `TypeError` and stopped the import.

## Change

One helper, `langfuseToolCall`, reads the name from `name`, `function.name` or `toolName`; the id from `id` or
`toolCallId`; and the arguments from `arguments`, `function.arguments`, `args` or `input`. Non-object entries are
skipped. OpenAI-shape calls read exactly as before (their keys come first).

## Checked

- New `harness-ledger/tests/langfuse-tool-calls.test.mjs`: AI SDK 4 calls keep name, id and distinct argument
  hashes, and two different calls are not a repeat; AI SDK 5 `input` calls still find the one real repeat; a TOOL
  observation fills in the AI SDK call rather than adding a second one; OpenAI-shape calls are unchanged and a
  `null` entry is skipped. All four fail on `main`.
- `harness-ledger/docs/FORMATS.md` lists both shapes.

## Trade-offs and assumptions

- Assumption: Langfuse holds AI SDK tool calls under `output.toolCalls` (or `output.tool_calls`) of a GENERATION,
  as when the `generateText` result is logged as the output. If an export puts them somewhere else (for example the
  output as a bare array of content parts), they are still not read; that is a separate gap, not changed here.
- `args` (an object) and OpenAI's `arguments` (a JSON string) hash differently for the same call. Repeats are found
  within one session, which comes from one SDK, so this does not split a real repeat.
- `input` is read last, so it would also pick up Anthropic-style `tool_use` blocks (`{ id, name, input }`) if a
  harness logged them there; that is the intended reading of those blocks too.
- No `--json` schema change: `toolCalls` entries keep the same fields.
