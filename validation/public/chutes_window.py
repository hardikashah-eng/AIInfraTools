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
    a = ap.parse_args(argv)
    try:
        import duckdb
    except ImportError:
        print("DuckDB is needed: pip install duckdb", file=sys.stderr)
        return 3
    con = duckdb.connect()
    q = lambda s: "'" + str(s).replace("'", "''") + "'"
    if a.table:
        con.execute(f"COPY (SELECT * FROM read_parquet({q(a.table)})) TO {q(a.out)} (FORMAT CSV, HEADER)")
        return 0
    if not (a.url and a.chute and a.t0 and a.t1):
        ap.error("give --url, --chute, --from and --to (or --table)")
    if a.url.startswith(("http://", "https://")):
        con.execute("INSTALL httpfs; LOAD httpfs;")
    n = con.execute(
        f"COPY (SELECT * FROM read_parquet({q(a.url)}) WHERE started_at >= CAST({q(a.t0)} AS TIMESTAMP) "
        f"AND started_at < CAST({q(a.t1)} AS TIMESTAMP) AND chute_id = {q(a.chute)} ORDER BY started_at) "
        f"TO {q(a.out)} (FORMAT CSV, HEADER)").fetchone()
    print(f"{a.out}: {n[0] if n else '?'} rows", file=sys.stderr)
    return 0 if n and n[0] else 4


if __name__ == "__main__":
    sys.exit(main())
