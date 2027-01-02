# Migration planner (spike)

`tools/migrate.mjs` compares the inference configuration you run now with the one you want to move to. Each side is
a sizer input object (the keys of `tools/size.mjs --input`: model, gpu, conc, tpot, ttft, ctx, wprec, kvprec, mode,
price, ...). The planner sizes each side with the sizer, then reports what changes and what to verify before cutover.

```bash
node tools/migrate.mjs --from current.json --to target.json           # the comparison and the checklist
node tools/migrate.mjs --from current.json --to target.json --json    # the same, as JSON
```

## What it reports

- **Each side's plan:** layout, GPUs provisioned, cost per hour and per million output tokens, TTFT and TPOT estimates.
- **The difference:** GPUs, cost per hour (percent) and per million output tokens.
- **Changed inputs, by kind:**
  - `quality`: `model`, `wprec`, `kvprec`. These change outputs, so they need an evaluation set.
  - `behavior`: `gpu`, `mode`, `ctx`, `attn`, `kvPolicy`. These change how the serving stack runs, so they need a replay.
  - `targets`: `ttft`, `tpot`, `conc`. Different targets make the cost delta not like for like.
  A field not given in one config is read as the sizer default and shown as `default`.
- **Blockers:** a target config that meets none of its targets. The text gives the fastest TPOT and TTFT the sizer
  found, so you can see how far the target is from feasible.
- **Checklist:** the steps that follow from the changes above, then the shadow-traffic and staged-cutover steps that
  apply to every migration.

Exit codes: 0 the migration can proceed to checks, 1 the target is blocked, 2 a usage error or an input the sizer rejects.

## What it does not do

- It does not measure anything. Every TTFT and TPOT here is the sizer's estimate. The checklist says what to measure.
- It does not run the checks. An evaluation set, a replay and a shadow run are yours to run.
- It does not price the engineering effort of a migration, or its risk of failure.

## Next steps, if the spike holds

- Read the current config from telemetry (the exporter scrapes `gpu-health` already reads) instead of a hand-written file.
- Calibrate the target side from a measured benchmark (`fleetops calibrate`) so the estimates come from measurements.
- Add a cutover record: the shadow numbers, the eval results, and who approved each step.
