# `fleetops data import app-log`: job output saved with `kubectl logs --timestamps` keeps its host and rank

Date: 2026-12-22. Status: draft PR.

## Problem

`fleetops/docs/SIGNALS.md` says `app-log` reads NCCL, RCCL or PyTorch job output, "optionally `kubectl logs
--timestamps`". kubectl's `--timestamps` puts an RFC 3339 time with nanoseconds and one space in front of each line
([kubectl logs reference](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_logs/); the nanosecond
format is from memory of real output, not from that page).

`ncclLog()` in `fleetops/src/adapters/logs.mjs` takes each line's time from `lineTime()`. Its first format is
journalctl's `-o short-iso`, "time host message", so a line that starts with an ISO time and has two more words is
read as time, host and message. Job output has no host there: the word after the time is the start of the line as the
job wrote it. For NCCL that is the `host:pid:tid [cudaDev]` prefix (as in `fleetops/tests/fixtures/signals/train.log`),
which is where `ncclLog` reads the node and the rank. `ncclLog` ignored `lineTime`'s host and matched the prefix on the
message alone, so the prefix was gone:

- without `--node`, every timestamped NCCL line was dropped (no node);
- with `--node N`, every timestamped NCCL line was filed under N, whichever host wrote it, with no rank;
- a PyTorch line starting `[rankN]:` lost its rank unless it also said `[Rank N]` later.

Reproduction on `main`: a file with one plain NCCL WARN line and the same line plus a `kubectl --timestamps` time, then
`fleetops data import app-log FILE --t …` writes 1 record, not 2.

## Change

In `ncclLog` only: when the line starts with an ISO date-time (`YYYY-MM-DDT`) and `lineTime` split off a host, put
that word back in front of the message. The time still comes from the line. Plain lines, dmesg, syslog and the kernel
log path (`kernelLog`, which `pull` and OTLP ingest call with a real host after the time) are unchanged.

## Trade-offs and assumptions

- A job log written through journald and exported with `journalctl -o short-iso` does have a host after the time. Its
  message now starts with that host and the process tag (`gpu-a01 python[12]: …`). `ncclLog` never used that host (the
  node comes from the NCCL prefix or `--node`), and the NCCL prefix did not match after the process tag before either,
  so no record changes; only `msg` starts with the host. Treating that case separately would mean guessing which of the
  two formats a file is in.
- `msg` of a timestamped line is now the line as the job wrote it, the same as for an untimestamped line.
- No `--json` shape changes; records that were dropped are now written, and their `node` and `rank` are the ones the
  line names.

## Checked

- New `fleetops/tests/app-log-kubectl-timestamps.test.mjs`: timestamped NCCL lines keep node, rank and time without
  `--node`; the line's own host wins over `--node` as it does untimestamped; a `[rankN]:` PyTorch line with a `+00:00`
  time keeps rank 3 and its fractional time; the CLI writes 3 records under the right hosts. All four fail on `main`.
- fleetops' suite, the skills' test, the root `npm test`, lint.

## Not checked

- Real `kubectl logs --timestamps` output from a training job; the tests use the repository's NCCL fixture lines with
  a kubectl-style time added.
