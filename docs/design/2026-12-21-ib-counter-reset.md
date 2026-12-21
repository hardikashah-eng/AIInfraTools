# `gpu-health accept`: InfiniBand error counters cleared between the snapshots

Date: 2026-12-21. Status: fixed. Code: `gpu-health/src/accept.mjs` (`checkIbErrors`); tests: `gpu-health/tests/accept-ib-reset.test.mjs`.

## Problem

`accept check` counts the scale-out port errors that the acceptance runs added: `ib-counters-after.txt` minus
`ib-counters-before.txt`, per port and counter. It kept any non-zero difference, negative ones included. The kernel's
InfiniBand port counters only count up until something clears them
([Documentation/ABI/stable/sysfs-class-infiniband](https://www.kernel.org/doc/Documentation/ABI/stable/sysfs-class-infiniband),
the source `accept` already cites for these files), so a counter that is lower after the runs was cleared in between:
`perfquery -R`, a driver reload, a reboot, or a switch-side reset. Then:

- `symbol_error` 100 → 40 gave −60; the port total was ≤ 0, `ib-errors` said "no error counts during the runs" and passed.
- `symbol_error` 100 → 40 and `link_error_recovery` 0 → 50 gave a total of −10: 50 real errors were cancelled out and
  the node passed, even with `accept.ib.maxErrors` set.

## Fix

Per counter, when a before value exists and `after < before`, count the after value (what the counter has counted since
it was cleared) and list the counter in the port's `measured.ports[].reset`. A counter that went up keeps the plain
delta. When any counter was cleared, the check adds a reason saying which, and that its counts are a lower bound; a
check that would otherwise pass is `warn`, because errors before the clear are unknown. `fail` and `warn` from the
threshold are unchanged.

## Trade-offs and assumptions

- **The after value is a lower bound, not the run's count.** Errors between the before snapshot and the clear are lost;
  nothing in the two files can recover them. Reporting the after value and saying so is the most the data supports.
- **Cleared → at least `warn`, not `fail`.** A clear during acceptance is suspicious but has ordinary causes (a reload
  in the runbook). `warn` keeps the node out of a silent pass, matching the module's rule that missing evidence is
  never a silent pass, without failing nodes for an operator's routine step. Operators who want it to gate set
  `accept.ib.maxErrors` as before.
- **Counters assumed not to wrap.** InfiniBand error counters saturate at their maximum rather than wrap (from memory
  of the IBA PortCounters definition, not re-checked here); a saturated counter stays equal, so it reads as no new
  errors, the same as before this fix.
- **`--json`:** adds an optional `reset` array to a port entry only when a counter went down. The schemas allow extra
  keys, and the example fixtures never reset, so the committed schema does not change.
