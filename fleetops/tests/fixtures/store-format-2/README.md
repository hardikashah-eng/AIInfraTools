# A format 2 store (the N-1 format)

The store layout fleetops wrote between store versioning (#164, 5b8b2e8) and the `metric` field rename (402e38c):
`fleetops-store.json` says format 2, and `metric` records carry their series in `name`, in the key order the OpenRCA
importer of d603f6f wrote (`t, component, name, family, value, source`). `fleetops data migrate` brings it to the
current format; `tests/migrate.test.mjs` and the `fleetops.data.migrate` output schema run on a copy or a dry run.

The values are synthetic (a CPU step and a latency rise on Tomcat01 at 08:03, a quiet disk on MG01): no OpenRCA
telemetry is redistributed. Don't run `--apply` on this folder; copy it first.
