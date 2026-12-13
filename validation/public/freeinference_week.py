#!/usr/bin/env python3
"""One week of the FreeInference agent trace as JSON lines that `aiinfra inference kv-tiers` and `agentic` read.

    python3 -I validation/public/freeinference_week.py --week DIR_OR_URL --out week.jsonl [--group 16]
        [--reference ref.json [--tallies tallies.parquet]] [--pydeps DIR]

DIR_OR_URL holds a week's `requests.parquet` and `sessions.parquet`: a downloaded release directory
(release/<week>/processed/) or its Hugging Face URL
(https://huggingface.co/datasets/harvardMadsys/freeinference_agentic_trace/resolve/main/release/<week>/processed).
Needs DuckDB (pip install duckdb); the repo's tools stay dependency-free and read the JSON lines this writes.

One line per request, in arrival order:
  session, agent        the top-level session and, for a subagent, its own session id (sessions.parquet's parents)
  start_ms, end_ms, ttft_ms, model, provider, step, step_trigger, waited_for
  prompt_tokens, completion_tokens, cache_read_tokens   as the provider reported them (cache reads are null when the
                        provider reports none)
  input_tokens          the prompt in the trace's own tokenizer (o200k), the unit the blocks are counted in
  block_ids, block_tokens   the prompt's chained 16-token prefix blocks; with --group G every G-th block id (and the
                        last one) is kept, so a block stands for G x 16 tokens. Chained ids identify their whole prefix,
                        so this is the same trace at a coarser cache block.

--reference writes what the trace itself says, to check the tools against: requests, top-level sessions, the cache-read
share of the prompt tokens on the calls whose provider reports cache reads (and how many do), and, from the release's
own cache replay (data/v1/simulation/<week>/tallies.parquet in github.com/HarvardMadSys/freeinference_agentic_trace),
the hit rate per TTL with no eviction but the TTL (policy ttl_only).

The FreeInference trace is CC BY 4.0 (Nixon et al., "A Large-Scale Characterization of Human-Driven Agentic Workloads",
arXiv:2612.11778).
"""
import argparse
import json
import sys


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--week", required=True, help="directory or URL holding requests.parquet and sessions.parquet")
    ap.add_argument("--out", required=True)
    ap.add_argument("--group", type=int, default=1, help="16-token blocks per cache block (1 keeps the trace's 16)")
    ap.add_argument("--reference", help="write what the trace says (cache reads, sessions, the release's replay) as JSON")
    ap.add_argument("--tallies", help="the release's tallies.parquet for this week (a path or URL), for --reference")
    ap.add_argument("--pydeps", help="a directory DuckDB was pip-installed into (--target), when it isn't on the path")
    a = ap.parse_args(argv)
    if a.group < 1:
        ap.error("--group must be 1 or more")
    if a.pydeps:
        sys.path.insert(0, a.pydeps)
    import duckdb
    con = duckdb.connect()
    base = a.week.rstrip("/")
    if base.startswith("http"):
        con.execute("INSTALL httpfs; LOAD httpfs;")
    req, ses = f"'{base}/requests.parquet'", f"'{base}/sessions.parquet'"
    parents = dict(con.execute(f"SELECT session_id, parent_session_id FROM read_parquet({ses})").fetchall())

    def root(s):
        seen = set()
        while parents.get(s) and s not in seen:
            seen.add(s)
            s = parents[s]
        return s

    g = int(a.group)

    def regroup(ids):  # every g-th id and the last: chained ids name their whole prefix (no SQL lambdas: any DuckDB)
        if g == 1 or not ids:
            return ids
        return [b for i, b in enumerate(ids, 1) if i % g == 0 or i == len(ids)]

    rows = con.execute(f"""SELECT session_id, step, start_ms, end_ms, ttft_ms, model, provider, step_trigger, waited_for,
        prompt_tokens, completion_tokens, cache_read_tokens,
        role_tokens.system + role_tokens.user + role_tokens.assistant + role_tokens.tool + role_tokens.tool_definitions AS input_tokens,
        block_ids FROM read_parquet({req}) ORDER BY start_ms, session_id, step""")
    cols = [d[0] for d in rows.description]
    n = 0
    with open(a.out, "w", encoding="utf-8") as f:
        while True:
            chunk = rows.fetchmany(2000)
            if not chunk:
                break
            for r in chunk:
                o = dict(zip(cols, r))
                top = root(o["session_id"])
                o["session"] = top
                if top != o["session_id"]:
                    o["agent"] = o["session_id"]
                o["block_ids"] = regroup(o["block_ids"])
                o["block_tokens"] = 16 * g
                f.write(json.dumps(o, separators=(",", ":")) + "\n")
                n += 1
    print(f"{n} requests -> {a.out} (blocks of {16 * g} tokens)", file=sys.stderr)
    if a.reference:
        ref = {"requests": n}
        ref["sessions"] = con.execute(f"SELECT count(*) FROM read_parquet({ses}) WHERE parent_session_id IS NULL").fetchone()[0]
        rep = con.execute(f"SELECT count(*) FILTER (WHERE cache_read_tokens IS NOT NULL) FROM read_parquet({req})").fetchone()[0]
        ref["cacheReadShareReported"] = con.execute(f"SELECT sum(cache_read_tokens) / sum(prompt_tokens) FROM read_parquet({req}) "
                                                    f"WHERE cache_read_tokens IS NOT NULL").fetchone()[0]
        ref["cacheReadShareNullsAsZero"] = con.execute(f"SELECT sum(coalesce(cache_read_tokens, 0)) / sum(prompt_tokens) FROM read_parquet({req})").fetchone()[0]
        ref["reportedShare"] = rep / n if n else 0
        if a.tallies:
            if a.tallies.startswith("http"):
                con.execute("INSTALL httpfs; LOAD httpfs;")
            ref["releaseReplayTtlOnly"] = {ttl: h for ttl, h in con.execute(
                f"SELECT ttl, hit_tokens::DOUBLE / (hit_tokens + miss_tokens) FROM read_parquet('{a.tallies}') "
                f"WHERE policy = 'ttl_only' AND scope = 'Agentic'").fetchall()}
        with open(a.reference, "w", encoding="utf-8") as f:
            json.dump(ref, f, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
