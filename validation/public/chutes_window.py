#!/usr/bin/env python3
"""Cut a CSV out of a Chutes Parquet file without downloading it: one model's requests in a time window.

The released trace (chutes_trace.parquet, 91 GB, 6.1 billion rows) is in time order, so DuckDB reads only the footer
and the row groups whose started_at range overlaps the window, by HTTP range requests. Also turns any small Parquet
table (the paper's caches) into CSV. Needs DuckDB: pip install duckdb.

    python3 chutes_window.py --url URL --chute ID --from '1970-06-26 04:06:00' --to '1970-06-26 04:19:00' --out r1.csv
    python3 chutes_window.py --table data/paper/cache/ttft_by_input_cached.parquet --out ttft_by_input_cached.csv
"""
import argparse
import sys


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", help="the trace: an https:// URL or a local Parquet file")
    ap.add_argument("--chute", help="chute_id to keep")
    ap.add_argument("--from", dest="t0", help="started_at from (inclusive)")
    ap.add_argument("--to", dest="t1", help="started_at to (exclusive)")
    ap.add_argument("--table", help="a small Parquet table to write as CSV instead")
    ap.add_argument("--out", required=True)
    ap.add_argument("--max-groups", type=int, default=20, help="refuse a window that overlaps more row groups than this")
    a = ap.parse_args(argv)
    try:
        import duckdb
    except ImportError:
        print("DuckDB is needed: pip install duckdb", file=sys.stderr)
        return 3
    con = duckdb.connect()
    # bounded, so a CI runner is never at risk whatever the remote file does
    con.execute("SET threads TO 4; SET memory_limit = '3GB'; SET preserve_insertion_order = false;")
    q = lambda s: "'" + str(s).replace("'", "''") + "'"
    if a.table:
        con.execute(f"COPY (SELECT * FROM read_parquet({q(a.table)})) TO {q(a.out)} (FORMAT CSV, HEADER)")
        return 0
    if not (a.url and a.chute and a.t0 and a.t1):
        ap.error("give --url, --chute, --from and --to (or --table)")
    if a.url.startswith(("http://", "https://")):
        con.execute("INSTALL httpfs; LOAD httpfs;")
    # plan from the footer first: which row groups the window overlaps. The file is in time order, so that is a
    # handful; if it is not (another file, a re-release), stop rather than scan 91 GB.
    groups = con.execute(
        f"SELECT row_group_id, row_group_num_rows, TRY_CAST(stats_min_value AS TIMESTAMP), TRY_CAST(stats_max_value AS TIMESTAMP) "
        f"FROM parquet_metadata({q(a.url)}) WHERE path_in_schema = 'started_at' ORDER BY row_group_id").fetchall()
    t0, t1 = con.execute(f"SELECT CAST({q(a.t0)} AS TIMESTAMP), CAST({q(a.t1)} AS TIMESTAMP)").fetchone()
    hit = [g for g in groups if g[2] is not None and g[3] is not None and g[2] < t1 and g[3] >= t0]
    print(f"{a.url}: {len(groups)} row groups, {len(hit)} overlap the window ({sum(g[1] for g in hit):,} rows)", file=sys.stderr, flush=True)
    if not hit:
        print("no row group overlaps the window", file=sys.stderr)
        return 4
    if len(hit) > a.max_groups:
        print(f"{len(hit)} row groups overlap the window (more than --max-groups {a.max_groups}): the file is not in time order; "
              "refusing to read that much", file=sys.stderr)
        return 5
    n = con.execute(
        f"COPY (SELECT * FROM read_parquet({q(a.url)}) WHERE started_at >= CAST({q(a.t0)} AS TIMESTAMP) "
        f"AND started_at < CAST({q(a.t1)} AS TIMESTAMP) AND chute_id = {q(a.chute)}) "
        f"TO {q(a.out)} (FORMAT CSV, HEADER)").fetchone()
    print(f"{a.out}: {n[0] if n else '?'} rows", file=sys.stderr)
    return 0 if n and n[0] else 4


if __name__ == "__main__":
    sys.exit(main())
