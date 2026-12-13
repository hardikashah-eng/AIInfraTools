#!/usr/bin/env python3
"""RCAEval (phamquiluan/RCAEval on Hugging Face, MIT) for the public-data validation: the cases of one suite, each case's
metrics.parquet written as metrics.csv next to its inject_time.txt, in the layout `fleetops data import rcaeval` reads.
Only the metrics are downloaded (logs and traces are large and, on RE2-OB, did not change the ranking).

    python3 validation/public/rcaeval_cases.py OUT_DIR [--dataset RE2-OB] [--limit N]

Prints JSON: {dataset, cases: [dir, ...], missing: [...]}. Exit 3 when DuckDB is missing and can't be installed, so the
step is skipped, not failed. RCAEVAL_BASE overrides the download base (default the dataset's resolve/main URL).
"""
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

BASE = os.environ.get("RCAEVAL_BASE") or "https://huggingface.co/datasets/phamquiluan/RCAEval/resolve/main"
UA = {"User-Agent": "aiinfra-public-data-validation/1"}


def duckdb_module():
    try:
        import duckdb
        return duckdb
    except ImportError:
        pass
    # a CI runner has pip; install into the user site and pick it up without restarting
    r = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--user", "duckdb==1.4.1"], capture_output=True, text=True)
    if r.returncode != 0:
        return None
    import site
    site.addsitedir(site.getusersitepackages())
    try:
        import duckdb
        return duckdb
    except ImportError:
        return None


def get(url, dest):
    dest = Path(dest)
    if dest.exists() and dest.stat().st_size > 0:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r, open(str(dest) + ".part", "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    os.replace(str(dest) + ".part", dest)


def main(argv):
    if not argv or argv[0].startswith("-"):
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(argv[0])
    dataset = argv[argv.index("--dataset") + 1] if "--dataset" in argv else "RE2-OB"
    limit = int(argv[argv.index("--limit") + 1]) if "--limit" in argv else None
    duckdb = duckdb_module()
    if duckdb is None:
        print("needs DuckDB (pip install duckdb)", file=sys.stderr)
        return 3
    con = duckdb.connect()
    raw = out / "raw"
    get(f"{BASE}/cases.parquet", raw / "cases.parquet")
    rows = con.execute(f"SELECT \"case\", inject_time FROM read_parquet('{(raw / 'cases.parquet').as_posix()}') WHERE dataset = ? ORDER BY \"case\"", [dataset]).fetchall()
    if limit:
        rows = rows[:limit]
    cases, missing = [], []
    for case, inject in rows:
        d = out / "cases" / case
        try:
            get(f"{BASE}/{urllib.parse.quote(case)}/metrics.parquet", raw / case / "metrics.parquet")
        except Exception as e:  # one missing case is reported, not fatal
            missing.append(f"{case}: {e}")
            continue
        d.mkdir(parents=True, exist_ok=True)
        csv = d / "metrics.csv"
        if not csv.exists():
            con.execute(f"COPY (SELECT * FROM read_parquet('{(raw / case / 'metrics.parquet').as_posix()}')) TO '{csv.as_posix()}' (HEADER)")
        (d / "inject_time.txt").write_text(str(int(inject)))
        cases.append(str(d))
    print(json.dumps({"dataset": dataset, "cases": cases, "missing": missing}))
    return 0 if cases else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
