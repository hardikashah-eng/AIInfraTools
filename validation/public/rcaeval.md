# RCAEval: which service failed

[RCAEval](https://github.com/phamquiluan/RCAEval) (Pham et al., WWW '25; MIT) injects faults into microservice
systems and records each one's root-cause service, fault type and injection time. 735 cases cover three systems
(Online Boutique, Sock Shop, Train Ticket) and 11 fault types. This evaluation uses Online Boutique:
- **RE1-OB:** metrics only (CPU, memory, workload, latency, errors), 10 to 70 minutes at 1 s, the fault injected halfway.
- **RE2-OB:** metrics, logs and traces, 24 minutes, the fault at minute 12. Six fault types: cpu, mem, disk, delay, loss, socket.

## Before

fleetops had no way to read per-service metrics. Its root-cause rules name a kind of cause (a change, the hardware,
load, KV pressure), never a service, so "which service is at fault" scored 0 in every case.

## What changed

- **A `metric` record kind:** `{ component, metric, value }`, one value of one series of one component.
- **The importer:** `fleetops data import rcaeval CASE_DIR…` reads a case's `metrics.csv` (averaged per `--step`,
  10 s by default), `logs.csv` and `traces.csv` (per-minute line, error, span and p95 counts per service), and writes
  the case's label with `--labels-out`. The Hugging Face copy is Parquet:
  `duckdb -c "COPY (SELECT * FROM 'metrics.parquet') TO 'metrics.csv' (HEADER)"` writes the CSV.
- **`fleetops rca localize`:** finds the change point and ranks the components by how far their metrics left their
  normal range ([RCA.md](../../fleetops/docs/RCA.md#which-service-rca-localize)).
- **`rca diagnose` and `rca eval`:** the diagnosis lists the components that moved most, and labels with
  `"cause": "component"` are scored against that list.

## Results

The data came from the RCAEval Hugging Face copy, downloaded on a user's PC: 167 cases with metrics, 77 of RE1-OB's
125 and all 90 of RE2-OB. The parameters were chosen on RE1-OB and checked on RE2-OB, which was held out:
- the 1% level floor on the normal spread;
- the onset rule (z 10, 3 series, 6 checks).

The weekly public-data run re-checks the RE2-OB numbers from Hugging Face (`rcaeval` step).

**Ranking, given the injection time** (the setting RCAEval's own evaluation uses). Avg@5 is the mean of top-1 to top-5:

| Suite | Cases | Top-1 | Top-3 | Avg@5 |
|---|---:|---:|---:|---:|
| RE1-OB | 77 | 77% | 94% | 0.90 |
| RE2-OB (held out) | 90 | 86% | 96% | 0.95 |
| all | 167 | 81% | 95% | 0.93 |

Per fault, RE2-OB:

| Fault | Cpu | Mem | Disk | Socket | Delay | Loss |
|---|---:|---:|---:|---:|---:|---:|
| Top-1 | 93% | 87% | 93% | 87% | 80% | 73% |
| Avg@5 | 0.99 | 0.97 | 0.99 | 0.97 | 0.88 | 0.91 |

RE1-OB's loss faults are the hardest: top-1 48%, Avg@5 0.74. Its 25 cases have latency series only, and packet loss
shows up as much in a service's callers as in the service itself.

The level floor matters:

| | RE1-OB top-1 | RE2-OB top-1 |
|---|---:|---:|
| Without it | 53% | 82% |
| With it | 77% | 86% |

The floor also makes the answer stable: with it, the top-1 service is the same in 99–100% of cases when the window's
start moves by 10 s. Without it, a 4% step in redis's memory, whose interquartile range is near zero while healthy,
outranked a 50-fold CPU rise in the faulty service.

**Detection** (the change point found without being told; a hit is within a minute before to ten minutes after the
injection):

| Suite | Found | Too early | Normal periods with a false change |
|---|---:|---:|---:|
| RE1-OB | 66% | 7 cases | 9% (of 5- to 35-minute periods) |
| RE2-OB (held out) | 93% | 2 cases | 2% (of 12-minute periods) |

With the change point the detector finds itself, the ranking is top-1 82% and top-3 91% on RE2-OB, and 55% and 69% on
RE1-OB, where the detection misses a third of the faults.

**Logs:** adding RE2's logs (per-minute lines and error lines per service) changed no case's rank.

**For comparison:** RCAEval's README reports BARO's Avg@5 on RE2-TT (Train Ticket, a different system), not on
Online Boutique: cpu 0.72, mem 0.99, disk 1.0, socket 0.83, delay 0.63, loss 0.64. The numbers above are not a
head-to-head comparison. BARO wasn't run here.

## Limits

- **Online Boutique only:** Sock Shop, Train Ticket and RE3's code-level faults weren't evaluated.
- **48 RE1-OB cases are missing:** most of its cpu and mem cases were left out of the sample to stay under the
  upload size, so RE1-OB's per-fault numbers cover delay, disk and loss.
- **Traces weren't evaluated:** the importer reads traces, but they came as per-minute rollups in this sample, so they
  weren't part of the evaluation.
- **The ranking says where the fault is, not how it spread:** a fault that shows up most in a caller's latency
  (packet loss, delay) can rank the caller first. A dependency graph from traces is the follow-up.
- **Metrics are averaged over 10 s:** the published files are at 1 s; `--step 1` keeps every row, but the importer
  writes ten times as many records.
