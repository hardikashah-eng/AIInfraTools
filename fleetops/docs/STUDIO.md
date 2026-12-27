# Intelligence Studio

Intelligence Studio ([on the Pages site](https://hardikashah-eng.github.io/AIInfraTools/studio/)) says what needs a
person in the fleet, where it is, and the evidence. **Home** has tiles and the top actions, **Fleet map** has sites, nodes
and accelerators of any vendor, and **Investigate** has the questions and saved queries to start from. Every number links
to the query that gives it in [Infrascry](QUERY.md). Studio is read-only: it proposes, and a person approves through
gpu-health's approval queue and fleetops' dry runs.

![Intelligence Studio's Home](../../docs/img/studio-home.png)

## Data sources

Pick one in the header. Every tile, action, fleet-map card and question comes from it through the same read-only query
routes (`/api/fleet-query`) that the CLI, `fleetops serve` and agents use.

| Source | What it reads | What leaves the page |
|---|---|---|
| **Sample data** | the bundled synthetic fleet (two sites, historical), labelled "Sample data" | nothing |
| **Live** | your `fleetops serve`, over a rolling window up to now: the last hour, 24 hours or 7 days | queries to that server only |
| **History** | the same server, over a UTC range you pick (up to 400 days) of its stored data | queries to that server only |
| **Offline file** | a snapshot file, read in the browser tab | nothing: the file is never uploaded |

With a window chosen (Live, History), every query carries it as its scope, so the tiles cover that window and say so
("last hour", or the range). With the sample or a file, each tile uses its own window back from the latest record.

### Live and History: connect your fleetops

The page calls your server from the browser, so the server has to allow the page's origin, and it has to be https unless
it runs on this machine (browsers treat `localhost` as secure):

```bash
fleetops token create --tokens tokens.json --name studio --roles read      # prints the token once
fleetops serve --tokens tokens.json --cors-origin https://hardikashah-eng.github.io
# or, the query routes alone:
fleetops query ui --tokens tokens.json --cors-origin https://hardikashah-eng.github.io
```

Then choose Live or History, type the server's address and the token, and Connect.

**Sign in instead of a token.** If your fleetops has sign-in turned on ([OIDC.md](OIDC.md)), open Studio from the
server itself at `https://fleetops.example.com/studio/`, or go to `/auth/login`, which lands there. Studio opens Live
on that server and needs no token or `--cors-origin`. A 401 shows **Sign in**; when signed in, the link reads
**Sign out**. Your identity provider's groups decide what you see.

- **The token** stays in this browser tab (sessionStorage) and is sent only to that server. It is never put in a URL or a
  link, and closing the tab forgets it. The server address and the window are remembered in this browser (localStorage).
- **Evidence links** open Infrascry on the same server and window: Infrascry reads the server and the token from the same
  tab, and the window from the link (`source=connect&scopeTime=live:3600`, or `scopeTime=custom&scopeFrom=…&scopeTo=…`).
- **Errors say what to fix.** An unreachable server, or one that does not allow this page, names the
  `--cors-origin` flag. A refused token (401/403) names `fleetops token create … --roles read`. A failing query names the
  saved query that failed.

### Offline file: a snapshot

Make a snapshot of a time range from a store, then open it in Studio (Offline file):

```bash
fleetops query snapshot --store DIR --from 2026-11-25T00:00:00Z --to 2026-12-01T00:00:00Z --out fleet.json
```

A snapshot is normalized JSON, at most 10 MiB and 50,000 records; export a smaller range if it is refused. Review it
before you share it: it carries what the store holds for that range. An evidence link from an offline Studio opens
Infrascry in its offline mode, which asks for the same file (a page can't hand a file to another page without uploading
it) and then runs the query.

## Limits

- Live and History read what the server's token may see: a tenant-scoped token shows that tenant's slice.
- A snapshot opened in Studio is not carried into Infrascry; open it there too.
- Live uses this browser's clock for "now". A store whose newest records are older than the window shows empty tiles:
  choose History for past data.
