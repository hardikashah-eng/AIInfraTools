# MCP: a required argument sent as null is missing

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`callTool` in `mcp/server.mjs` checks each tool's `required` arguments before it runs the tool's command. The check
rejected `undefined` and `''` but let JSON `null` through. The tools then build their command lines with `String(...)`
(for example `what_fits`: `'--gpu', i.gpu, '--nodes', String(i.nodes)`), so a client that sends `null` for a required
argument ran the command with the word `null`:

- `what_fits` with `{"gpu": "H100", "nodes": null}` ran `fleetops serving fit --gpu H100 --nodes null --json`, exit 0,
  and came back as a successful result in which each of the 45 catalog models carries 0 requests per second ("needs 1
  node(s) even at the lowest load"). An agent reads that as "nothing fits on H100s".
- `what_fits` with `{"gpu": null, "nodes": 2}` came back as a successful result with 45 rows, each holding
  `Cannot read properties of undefined (reading 'domain')`.
- `size_inference` with `{"model": null}` and `fleetscope_run` with `{"template": null}` failed, but with `Unknown model
  "null"` and `Unknown template "null"`, which name a value the client never sent.

The tools' input schemas declare these arguments as `string` or `number`, so `null` is not a valid value for any of
them. Optional arguments already treated `null` as absent (`opt()` in the same file skips `undefined`, `null` and `''`);
only the required check differed.

Reproduced on main (1fccbb4) with `callTool` directly and over `tools/call`.

## Fix

One condition in `callTool`: a required argument that is `undefined`, `null` or `''` is missing, and the tool answers
`missing required argument: NAME` with `isError: true`, before anything is spawned. This is the same set of "absent"
values `opt()` uses, so required and optional arguments now agree.

`tests/mcp-required-null.test.mjs` (new) checks the two `what_fits` cases, every tool with a required argument given
`null` for its first one (none may spawn a command), the same over JSON-RPC `tools/call`, and that `undefined` and `''`
are still missing while `0` is still a value. On main, four of its five tests fail.

## Trade-offs and assumptions

- Only `null` is added. Wrong types (a string for `nodes`, a number for `gpu`) are still passed to the command, which
  judges them; a full JSON Schema validation of every tool's input is a larger change and is not made here.
- `0` and `false` stay values: a required count of 0 is for the command to accept or refuse, not the server.
- Assumed: no client relies on `null` reaching a command as the text `null`. No tool documents that, and every schema
  types these arguments as strings or numbers.
- No `--json` output, schema, skill copy or dist page changes: `mcp/server.mjs` is not bundled or copied into `skills/`.
