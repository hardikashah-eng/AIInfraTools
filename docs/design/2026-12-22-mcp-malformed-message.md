# MCP server: a malformed message gets an error, not a stopped server

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`aiinfra mcp` (`mcp/server.mjs`) reads one JSON-RPC message per line. `serve()` parsed each line and called
`handle(msg)`, which began with `const { id, method, params = {} } = msg`. Nothing guarded what the line parsed to:

- a line `null` (valid JSON) threw `Cannot destructure property 'id' of 'msg' as it is null`;
- a batch holding one, `[null, …]`, threw the same inside `Promise.all`;
- `{"method": "initialize", "id": 1, "params": null}` threw at `params.protocolVersion`, because a destructuring
  default applies to `undefined` only, not to `null`.

Each throw was an unhandled rejection in the readline `line` listener, and Node 22 ends the process on one. The MCP
client lost every tool until it restarted the server. Reproduction on main:

```
printf 'null\n' | node mcp/server.mjs        # TypeError, exit 1
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":null}\n' | node mcp/server.mjs   # TypeError, exit 1
```

Other malformed messages did not crash but were answered wrongly: `[1]` and `[]` got no answer, an object id was
echoed back, and a response sent to the server got "Method not found".

## Fix

Read the envelope the way the [JSON-RPC 2.0 specification](https://www.jsonrpc.org/specification) (sections 4, 4.2,
5.1 and 6) describes it:

- not an object, no string `method`, or an `id` that is not a string, a number or null: Invalid Request, -32600,
  id null;
- `params` that is not an object or an array: Invalid params, -32602 (no answer for a notification);
- `params: null`: read as no params, so a client that sends it still initializes;
- an empty batch: one Invalid Request; a bad element of a batch: its own Invalid Request beside the other answers;
- an object with no `method` and a `result` or `error` (a response): not answered, since this server sends no
  requests;
- `serve()` wraps each message: anything that still throws answers that message with -32603 (when it has an id) and
  the server keeps running.

Well-formed traffic is unchanged; `tests/mcp.test.mjs` passes as before.

## Trade-offs and assumptions

- `params: null` is accepted (the specification says params, if present, is structured). Refusing it would be
  stricter but would turn a client quirk into a failed handshake; accepting it costs nothing.
- An Invalid Request always carries id null, as the specification's own examples do, even when the message had a
  usable id (say, a valid id and no method). A client waiting on that id times out instead of matching the error;
  echoing a usable id would be friendlier and is left for later.
- The `"jsonrpc": "2.0"` member is still not checked, as before: a client that leaves it out keeps working.
- The -32603 catch-all has no test that reaches it: every throw found is now handled before it. It is there so the
  next one answers instead of exiting.
- Not changed: a required tool argument given as `null` still reaches the CLI as the string `null` (for example
  `Unknown template "null"`), and `arguments` that is not an object reads as no arguments. Both answer with an error
  and do not crash.

## Checked

`tests/mcp-malformed.test.mjs` (4 tests) fails on main (crash, or the wrong answer) and passes with the fix; root
`npm test` passes.
