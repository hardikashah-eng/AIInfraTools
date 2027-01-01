# ADR: a `quota` record kind in the fleetops store

Date: 2027-01-01. Status: proposed.

## Decision

fleetops stores how full a file system, or one project's, user's or group's share of it, is at a moment as a new record
kind: `quota { fs, scope, id?, owner?, node?, bytesUsed?, bytesLimit?, filesUsed?, filesLimit? }`. `data import
lfs-quota`, `df` and `custom` write it, and the `quota-full` rule reads it.

## Why this is hard to reverse

Stores outlive a release. Once a fleet has `quota` records, renaming the kind or a field needs a store migration, and
saved queries (`FROM quota …`) break. The other parts of this change (rules, log codes, detection) can be changed or
removed without touching stored data.

## Alternatives

- **New fields on `storage`.** Those records are I/O over a window (operations, latency) against one target, and
  `storage-stall` averages over them. A level at a moment for one project is another thing: every reader would have to
  tell the two apart.
- **A `log` record, as node conditions are.** It would work for "it is full", but not for how close the others are, and
  the numbers could not be queried or watched over time.
- **A `metric` record per number.** Used and limit would be separate rows that each reader has to join.

## Consequences

- No migration: a store without the kind reads as empty, and an older fleetops ignores the directory.
- `owner` is given at import (`--owner`), because Lustre knows only a project number. Without it a full quota is blamed only
  when it is the only one known on that file system.
- Space and files are both kept although most tools show only space, since their limits give the same error.
