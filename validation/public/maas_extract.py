#!/usr/bin/env python3
"""Alibaba MaaS 2026 (cluster-trace-v2026-maas) for the public-data validation: one Parquet shard of instance_daily,
pulled out of the 10.5 GB zip with HTTP range requests (nothing else is downloaded), a week of it written as CSV for
`gpu-ledger import maas`, and what the trace itself says about that week, computed with DuckDB, to check the tool
against.

    python3 validation/public/maas_extract.py OUT_DIR [--days 140-146] [--shard 0]

Prints JSON: {csv, rows, gpuHours, idleShare, byWorkload, lowBusyIdleGpuH, ...}. Exit 3 when the server ignores range
requests (the whole archive would have to be downloaded) or DuckDB is missing, so the step is skipped, not failed.
Needs Python 3.9+ and DuckDB (pip install duckdb).
"""
import io
import json
import os
import sys
import urllib.request
import zipfile
from pathlib import Path

URL = os.environ.get("MAAS_DAILY_ZIP_URL") or "https://tre-clusterdata.oss-cn-hangzhou.aliyuncs.com/cluster-trace-v2026-maas/data/instance_daily.zip"
UA = {"User-Agent": "aiinfra-public-data-validation/1"}


class RangeFile(io.RawIOBase):
    """A seekable read-only file over HTTP range requests."""

    def __init__(self, url):
        self.url, self.pos = url, 0
        with urllib.request.urlopen(urllib.request.Request(url, headers={**UA, "Range": "bytes=0-0"}), timeout=60) as r:
            if r.status != 206:
                raise OSError("the server ignores range requests")
            self.size = int(r.headers["Content-Range"].split("/")[-1])

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos

    def readinto(self, b):
        if self.pos >= self.size or not len(b):
            return 0
        end = min(self.size, self.pos + len(b)) - 1
        with urllib.request.urlopen(urllib.request.Request(self.url, headers={**UA, "Range": f"bytes={self.pos}-{end}"}), timeout=300) as r:
            data = r.read()
        b[: len(data)] = data
        self.pos += len(data)
        return len(data)


def main(argv):
    if not argv or argv[0].startswith("-"):
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(argv[0])
    opt = lambda k, d: argv[argv.index(k) + 1] if k in argv else d
    lo, hi = (int(x) for x in opt("--days", "140-146").split("-"))
    shard = int(opt("--shard", "0"))
    try:
        import duckdb
    except ImportError:
        print("DuckDB is not installed (pip install duckdb)", file=sys.stderr)
        return 3
    out.mkdir(parents=True, exist_ok=True)
    pq = out / f"instance_daily_part_{shard}.parquet"
    if not pq.exists():
        try:
            z = zipfile.ZipFile(io.BufferedReader(RangeFile(URL), buffer_size=8 << 20))
        except OSError as e:
            print(f"{URL}: {e}", file=sys.stderr)
            return 3
        names = sorted(n for n in z.namelist() if n.endswith(".parquet"))
        with z.open(names[shard]) as src, open(f"{pq}.part", "wb") as dst:
            while True:
                chunk = src.read(8 << 20)
                if not chunk:
                    break
                dst.write(chunk)
        Path(f"{pq}.part").rename(pq)
    con = duckdb.connect()
    con.execute(f"CREATE VIEW d AS SELECT *, 1 - zero_samples / samples AS busy FROM read_parquet('{pq.as_posix()}') WHERE day BETWEEN {lo} AND {hi}")
    csv = out / f"maas_daily_days_{lo}_{hi}.csv"
    con.execute(f"COPY (SELECT * EXCLUDE (busy) FROM d) TO '{csv.as_posix()}' (FORMAT CSV, HEADER, NULLSTR '\\N')")
    q = lambda sql: con.execute(sql).fetchone()
    # what the trace says, on the rows gpu-ledger keeps (GPUs and GPU-hours above zero)
    keep = "gpu_count > 0 AND gpu_hours > 0"
    rows, gh = q(f"SELECT count(*), sum(gpu_hours) FROM d WHERE {keep}")
    idle = q(f"SELECT sum(gpu_hours * (1 - busy)) / sum(gpu_hours) FROM d WHERE {keep} AND samples > 0")[0]
    by = {w: {"gpuHours": g, "idleShare": i} for w, g, i in con.execute(
        f"SELECT workload, sum(gpu_hours), sum(gpu_hours * (1 - busy)) FILTER (WHERE samples > 0) / sum(gpu_hours) FILTER (WHERE samples > 0) "
        f"FROM d WHERE {keep} GROUP BY 1").fetchall()}
    # online replicas busy under 20% of the time, at least 2 GPU-hours each: the idle the ledger should find
    low = q(f"SELECT sum(gpu_hours * (1 - busy)) FROM d WHERE {keep} AND samples > 0 AND workload = 'online' AND busy < 0.2 AND gpu_hours >= 2")[0]
    sm = q(f"SELECT sum(gpu_hours) FILTER (WHERE sm_util IS NOT NULL) / sum(gpu_hours) FROM d WHERE {keep}")[0]
    gpu_types = q("SELECT count(DISTINCT gpu_type) FROM d")[0]
    print(json.dumps({"csv": str(csv), "days": [lo, hi], "shard": shard, "rows": rows, "gpuHours": gh, "idleShare": idle, "byWorkload": by,
                      "lowBusyOnlineIdleGpuH": low or 0, "smMeasuredShare": sm, "gpuTypes": gpu_types}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
