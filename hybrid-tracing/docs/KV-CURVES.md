# Measured KV payload-size curves

See the [Hybrid Path Doctor input guide](PATH-DOCTOR.md) for the baseline evidence schema.

Add a top-level `kvCurve` to an evidence file, with `{samples, options}`. Each sample
uses the existing KV observation fields plus `route` (an opaque scope for fixed
model, load, cache state and cost basis), `bytes` (the matched payload-size treatment,
not the actual transfer bytes), and `split` (`discovery` or `heldout`). Use a globally
unique `pairId` for each logical request in its split and provide all three strategy
observations. Set `options.sloMs` and keep the pair-count and SLO-rate floors.
Normal `aiinfra hybrid diagnose` emits `kvCurve` alongside the existing output.

Per route, `strategies` includes each measured p99 and cost per SLO-meeting request.
A bracket is returned only when both disjoint splits agree at every sampled size and
there is exactly one observed crossover from move to recompute. Missing or conflicting
data withholds the bracket. The endpoints are adjacent observed sizes, not an estimate
of an exact threshold or production routing advice.
