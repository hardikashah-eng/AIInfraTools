# ClusterProof evidence fixtures

Synthetic, written for `fleetops/tests/clusterproof-evidence.test.mjs` (2026-12-21). No file here comes from a real
node or cluster, and no number in them is a measurement: `src/` holds made-up outputs in the shape of `dcgmi diag`,
the ROCm Validation Suite (`rvs`), `hl-smi` and nccl-tests' `all_reduce_perf`, and the values passed with `--measure`
(81,000 GFLOPS, 350 GB/s) are placeholders.

`bundle/` is the bundle the test's `STEPS` build from `src/` with `fleetops proof add`. The test rebuilds it and
compares bytes, so a change to format v0 (fields, canonical JSON, hashing) fails there. If the format changes on
purpose, rebuild it (run the four `proof add` commands in `src/`) and update `HEAD` in the test. `.gitattributes`
keeps these files' line endings, since their bytes are hashed.
