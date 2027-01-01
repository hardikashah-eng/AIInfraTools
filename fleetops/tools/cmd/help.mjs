// fleetops CLI: help (see ../fleetops.mjs for the entry point and dispatch)

export const HELP = `fleetops — shared data layer for AIInfraTools

  fleetops data import SOURCE FILE... [--store DIR] [options]     load records into the store
  fleetops data import bundle FILE.tar.gz|DIR                     a trace bundle (tools/collect.sh): every file, by its
                                                                 manifest entry or by content
  fleetops send FILE.tar.gz|DIR --to URL [--token T]              upload a bundle to a fleetops server (POST /v1/bundle)
  fleetops procure aws-blocks --gpu H100 --gpus 64 --days 7       the read-only AWS command listing Capacity Blocks on offer
  fleetops procure gcp-calendar --gpu H200 --gpus 64 --days 7 --region us-central1   the read-only GCP calendar-mode advice
  fleetops data repair-receipt KIND FILE... [--store DIR]         reimport normalized JSONL and verify supplied record identities; historical completeness unknown
  fleetops data summary [--store DIR]                             records per kind, time range and sources
  fleetops data query KIND [--from T] [--to T] [--where k=v]... [--limit N]
  fleetops data node NODE [--from T] [--to T]                    versions, shared switch/rack/PDU, log faults, changes
  fleetops data requests [--from T] [--to T]                     per-request records (stages, replica) from stored spans
  fleetops data rollup [--steps 60,3600]                         minute and hour device rollups (rollup-60/, rollup-3600/)
  fleetops data compact [--raw-days 7] [--apply]                 drop old raw device/request/span days after rolling up,
                                                                 keeping incident windows at full resolution (keep/)
  fleetops data migrate [--apply]                                bring the store to the current schema version
  fleetops serve [--port 9400] [--host 127.0.0.1] [--tokens FILE] [--oidc FILE] [--on-prem [HOSTS]] [--site S] [--max-queue 200000]
        ingest (remote_write, OTLP over HTTP: protobuf or JSON) and serve the read API (/api/…); tokens scope reads to a tenant; every API read
        is audited in <store>/audit/api.jsonl; request content is redacted at ingest; --on-prem refuses outbound calls
        to hosts not listed (also FLEETOPS_EGRESS_ALLOW); --watch-k8s [SECONDS]: inside a cluster, also follow its
        pods and events, and read its nodes and DRA objects every SECONDS (default 120; get, list and watch only);
        --cors-origin ORIGIN (repeatable; also FLEETOPS_CORS_ORIGINS): a browser page at ORIGIN, such as the hosted
        Infrascry, may call the query routes (/api/fleet-query…) with a token; off by default, never *
        --oidc FILE (also FLEETOPS_OIDC_CONFIG, FLEETOPS_OIDC_ISSUER …): people sign in with your identity provider at
        /auth/login (Okta, Google, Entra ID, Keycloak; OIDC with PKCE), their groups mapped to roles and tenant scopes;
        bearer tokens keep working; Studio and Infrascry are served at /studio/ and /infrascry/ (docs/OIDC.md)
  fleetops cluster-watcher --hub URL --site NAME [--token-file FILE] [--every 120] [--listen 9401]
        inside another cluster: follow its pods, events, nodes and DRA objects and send them to a fleetops hub
        (POST /v1/k8s, an ingest token); read-only, no store; the Helm chart runs it in site mode
  fleetops token create --tokens FILE --name N [--roles read,ingest,admin] [--namespaces a,b] [--pools p] [--clusters c] [--infra]
  fleetops token list --tokens FILE
  fleetops data export gpu-health --out DIR [--from T] [--to T]   samples.jsonl, jobs.json, results.jsonl for gpu-health
  fleetops data export fleetscope-trace --out FILE [--pool P]     CSV for FleetScope's Trace replay node
  fleetops data export gpu-ledger --out usage.jsonl [--capacity cap.json] [--cluster C]   usage records for gpu-ledger (billing, waste)
  fleetops data export otel-metrics|datadog --out FILE [--at T] [--max-age 24h] [--per-entity] [--tags k:v,…]
                                                                 each command's current findings as gauges (aiinfra.finding.count
                                                                 by severity and entity type, aiinfra.finding.run.age): an OTLP/JSON
                                                                 request, or Datadog /api/v2/series payloads (one per line); files only
  fleetops demo --training [--days 7] [--tuned-at D]              training jobs with planted badput (for goodput and tune);
                                                                 --tuned-at applies two recommendations on day D
  fleetops demo [--scenario NAME] [--seed N] [--list] [--now]      a store with one planted cause (a benchmark scenario) to
                                                                 try detect, diagnose and incidents without a fleet;
                                                                 --now moves it so the incident ends now (for the agent)

Sources (SOURCE):
  exporter         DCGM / AMD / SambaNova exporter text      [--vendor V] [--t EPOCH] [--site S]
  vllm             vLLM /metrics snapshot                   --pool P [--before FILE | --window S] [--model M] [--gpu G] [--t EPOCH] [--site S] [--region R] [--service-type T] [--infrastructure-region R]
  genai            OpenTelemetry GenAI metrics: a Prometheus    [--before FILE] [--window S] [--pool P] [--model M] [--stack NAME] [--layer server|client]
                   scrape or OTLP/JSON (gen_ai.server.*,      [--kind serving|gateway] [--gateway G] [--gpu G] [--t EPOCH] [--site S] [--region R]
                   gen_ai.client.inference.*)                 serving records like vllm's, from any stack that emits the names (docs/GENAI-METRICS.md)
  epp              llm-d / Inference Gateway EPP /metrics   [--before FILE --window S] [--pool P]  flow control per pool and
                                                             priority band: dispatched, shed, no endpoints, wait, tenants
  prom-range       Prometheus query_range JSON              --field ttftP99|tpotP99|rate|kvUsage|… [--pool P] [--site S] [--region R] [--service-type T] [--infrastructure-region R]
  k8s-nodes        kubectl get nodes -o json                 inventory with versions; rack and zone edges; GPU nodes that offer no GPUs
  k8s-pods         kubectl get pods -A -o json
  dra              kubectl get resourceslices,resourceclaims,deviceclasses,pods -A -o json
                                                             Kubernetes DRA: inventory with GPU UUIDs, PCI and MIG devices;
                                                             placements with the devices each pod's claims hold
  slurm-nodes      scontrol show node -o                     (kernel version from OS=; drained nodes with the reason)
  nvidia-smi-q     nvidia-smi -q                             [--node N] (default: file name)  versions, serials, PCI → GPU map
  nvidia-topo      nvidia-smi topo -m                        [--node N]  NVLink and NIC affinity
  amd-smi-static   amd-smi static --json                     [--node N] [--rocm V]  versions, IFWI, PCI → GPU map
  amd-smi-topology amd-smi topology --json                   [--node N]  XGMI and PCIe peer links
  cloud-monitoring Google Cloud Monitoring timeSeries JSON    [--site S]  GKE node / TPU VM accelerator metrics → device samples
  ibnetdiscover    ibnetdiscover                             host → leaf → spine (with switch port numbers)
  perfquery        perfquery [-x] LID PORT output             [--switch NAME]  switch port counters (errors, xmit wait, data)
  ibqueryerrors    ibqueryerrors                              switch ports with error counters, fabric-wide
  ethtool          ethtool -S IFACE                           --node N --iface I  RoCE NIC counters: pause frames, discards, link errors
  ib-sysfs         grep -H . /sys/class/infiniband/*/ports/*/{counters,hw_counters}/*   --node N  host IB/RoCE port counters, CNPs, ECN marks
  fabric-prom      Prometheus query_range of switch counters  [--map metric=field,…]  UFM telemetry, SONiC, SNMP (ifInErrors, …)
  ports            JSON lines {t, switch, port, symbolErrors?, xmitWait?, pfcPause?, …}
  custom           your tool's JSON, JSON lines, CSV or Prometheus text   --map MAPPING [--dry-run]  any record kind, via a mapping file
  lustre-jobstats  lctl get_param obdfilter.*.job_stats (on an OSS) [--before FILE] [--fs NAME] [--target OST0003]  per-OST I/O per job
  openrca          an OpenRCA system folder (or its telemetry CSVs, raw or per-minute rollups)   [--all] [--labels-out FILE
                   [--baseline agent-SYSTEM.csv]]  per-component KPIs, span latency and log errors → metric records;
                   --labels-out writes rca eval labels from record.csv and query.csv
  mountstats       /proc/self/mountstats                      --node N [--before FILE --window S]  NFS latency per export
  storage          JSON lines {t, target, op, node?, job?, ops?, bytes?, latMs?}   anything else (S3 clients, loaders)
  lfs-quota        lfs quota -p|-u|-g ID MOUNT (no -h)         [--owner TEAM]  Lustre quota: space and number of files used
  df               df -B1 --output=source,fstype,itotal,iused,size,used,target   --node N  the same per file system
  mooncake         Mooncake Store master /metrics              [--server NAME] [--pool P,…]  KV-cache DRAM/SSD capacity, evictions, failed puts, per segment
  lmcache          a vLLM worker's /metrics with LMCache       --node N [--pool P] [--capacity-gb G] [--remote NAME]  local CPU cache and remote backend
  memtier          JSON lines {t, server, tier, capacityBytes?, usedBytes?, hitTokens?, evictions?, …}   any other memory tier (CXL, Redis, appliances)
  racks            CSV: node,rack,row,pdu,site
  kernel-log       journalctl -k (or -u nvidia-fabricmanager) -o short-iso | dmesg -T | dmesg | syslog | fabricmanager.log   [--node N] [--boot T] [--year Y] [--utc-offset H]
                   XID, NVLink, PCIe AER, AMD RAS, MCE, IB link, NFS/Lustre, OOM (GPU index from nvidia-smi-q / amd-smi-static imports)
  app-log          NCCL / PyTorch job output, NVIDIA device plugin log   [--node N] [--job J] [--t T]
  k8s-events       kubectl get events -A -o json             cordon/reboot/scale changes; NotReady/OOM/mount/evict logs
  nvsentinel       NVSentinel health events: event-exporter CloudEvents, datastore documents, kubectl get healtheventresources -o json
                   GPU faults (XIDs through gpu-health's table), what NVSentinel recommends and whether it is remediating
  helm-history     helm history REL -n NS -o json            [--release R] [--namespace NS]
  otlp-traces      OTLP/JSON traces (resourceSpans)          [--derive] (also write per-request records)
  kineto           PyTorch profiler trace JSON (one rank)    [--job J] [--node N] [--rank R] [--t0 T]   per-rank steps
  nccl-inspector   NCCL Inspector profiler-plugin JSON       [--job J] (default: from the nccl-inspector-<jobid> directory)
  tracelens        a TraceLens report (.xlsx, or the --output_csvs_dir directory)  [--job J] [--node N] [--gpu G] [--rank R] [--profile ID] [--t T]  GPU timeline, op categories, kernels, roofline, collectives
  step-log         JSON lines {t, rank, node, step, durS, commS?, dataS?, ckptS?, mfu?, loss?, gradNorm?, n?}   [--job J]
  requests         gateway or proxy request logs (LiteLLM, OpenAI-style usage, OTLP gen_ai spans, CSV with t, isl,
                   osl, ttft?, e2e?): token counts and latencies, never prompts   [--pool P] [--start T]
  rcaeval          an RCAEval failure case directory (metrics.csv, logs.csv, traces.csv, inject_time.txt) → per-service
                   metric records   [--step 10] [--log-step 60] [--labels-out FILE] (its root-cause service and fault)
  auto             recognize each file by its content (exporter scrapes, vLLM metrics, nvidia-smi, kubectl JSON,
                   sacct, kernel and NCCL logs, step logs, Kineto, OTLP, NCCL Inspector, request logs, …)
  admission        tools/admit-node.sh output: versions, topology, DCGM diag, NCCL bandwidth, burn-in and SDC canary of a node
  sdc-checks       JSON lines of silent-data-corruption checks: tools/sdc-canary.py output, or your trainer's
                   {t, check: param-checksum|replay|nan, node, gpu, job, step, rank, group, value, ok}
  sacct            sacct -P -X --format=JobID,JobName,State,ExitCode,Start,End,NodeList,AllocTRES
  changes          JSON lines of change events
  git-log          git log --date=unix --pretty=format:'@@%H|%ad|%an|%s' --name-only   [--repo NAME]
  gpu-health       a gpu-health state directory (events.jsonl, results.jsonl)
  philly-machines  Philly cluster_machine_list
  philly-gpu       Philly cluster_gpu_util                  [--from T] [--to T] [--step MIN] [--machines N|m1,m2]
  philly-jobs      Philly cluster_job_log                   [--from T] [--to T]
  azure-llm        Azure LLM inference trace CSV            [--pool P] [--limit N]
  mlperf           MLPerf mlperf_log_summary.txt files      [--isl N] (the path names the system, model and scenario)
  acme             AcmeTrace job trace CSV                  [--cluster NAME]
  gentd26          Alibaba GenTD26 directory (its CSVs)     [--window S]  gateway records per minute (rate, e2e and queue
                   latency, model/LoRA/ControlNet loads), the pods' GPU duty and memory, and the app trace per S (3600)
  swissai          SwissAI serving trace JSON lines or CSV  [--window S] [--gateway NAME]  gateway records per model per S
                   (300): requests, failed, failRate, latency of the successes, tokens (trace.jsonl 2025, data.jsonl 2024)
  findings         a diagnostic command's --json output     [--command NAME] [--t EPOCH]  one finding record per finding
                   (fleetops qos, disagg, impact, dra; aiinfra inference preflights, keys, policy, bom, drift, survive,
                   exit; any JSON with a findings array), for FROM finding in fleetops query

Calibration (fits are stored as calibration records; profiles are JSON files the tools read):
  fleetops calibrate benchmarks [--isl N] [--no-fleetscope] [--profile OUT]
        fit the Inference Sizer (and FleetScope) to benchmark records; runs named *interactive* are held out and checked
  fleetops calibrate serving --graph G [--from T] [--to T] [--holdout 0.25] [--profile OUT] [--graph-out G2] [--every SECONDS]
        fit each FleetScope pool of a graph to its serving records; --every re-fits on a schedule
  fleetops calibrate drift --graph G --profile P [--from T] [--to T] [--fail-on-drift]
        simulate the latest window with the stored multipliers; outside the 10%/20% bar → a drift record
  fleetops calibrate apply --graph G --profile P --out G2      write the multipliers into a FleetScope graph

One log view (every source, each line tied to its GPU and what ran on it; docs/LOGS.md):
  fleetops logs [TARGET] [--from T --to T | --around T --window 30m | --since 24h] [--severity hard|soft|all] [--source S,…]
        [--html FILE] [--json]      TARGET: GPU-UUID | NODE/INDEX | NODE | pod:NAME | job:NAME | pool:NAME
  fleetops logs [TARGET] --files F…   the same straight from raw files (kernel log, NCCL/PyTorch output, NVSentinel,
        kubectl get events/pods/nodes -o json, nvidia-smi -q, DCGM, …), recognized by content; nothing is stored

Root-cause analysis (diagnoses are stored as incident records):
  fleetops rca detect [--from T] [--to T] [--min-failures 20] [--targets targets.json] [--diagnose] [--format md]
        find job-failure and latency incidents (seasonal baseline + CUSUM, grouped), and nodes that left service
        together; --diagnose ranks causes for each
  fleetops rca diagnose --symptom job-failures|latency|device --from T --to T [--pool P] [--nodes n1,n2] [--format md]
  fleetops rca eval --labels FILE      top-1 / top-3 accuracy on labeled incidents (JSON lines: { incident, cause })
                                       labels with component / reason / time (OpenRCA) are also scored the way OpenRCA
                                       scores them, and a label's baseline prediction alongside; a label with cause
                                       "component" scores the localizer: is its component ranked first, in the top 3
  fleetops rca localize --from T --to T [--method change|calibrated]   which component changed (metric records)
        change: the change point (or --at T, e.g. a fault's start), every component ranked by how far its metrics
          left their normal range (median and IQR before) [--component C,…] [--z 10] [--min-series 3] [--persist 6]
        calibrated: each series' change against its own other windows, with the fault class [--lead 1800] [--ref-days 7]
        default: calibrated when the records carry fault families (data import openrca) and no --at is given
  fleetops rca bench [--per-cause 10] [--seed 1] [--only PREFIX] [--injections] [--labels FILE] [--weights W] [--fit OUT]
        [--min-top1 0.8] [--min-top3 0.95]
        accuracy per cause on synthetic scenarios (default), injected faults and/or postmortem labels; --fit writes rule
        weights fitted on the labels (held-out accuracy reported); exit 5 below the bar
  detect/diagnose/bench take --weights W. detect: --method cusum (default) | threshold, --bin S, --group-gap S, --where k=v

Incidents (lifecycle as incident_event records; paging is a dry run unless --live):
  fleetops incidents open [--from T] [--to T]        detect, diagnose, open the new ones (severity from the symptom's size)
  fleetops incidents list [--status open|acknowledged|mitigated|resolved]
  fleetops incidents ack|mitigate|resolve|reopen|assign|severity|note ID --by NAME [--note TEXT] [--owner O]
        [--severity sev1..sev4] [--cause RULE --component X]   (resolve --cause stores the confirmed cause as a label)
  fleetops incidents show ID | timeline ID [--out FILE.html] | postmortem ID [--out FILE.md]
  fleetops incidents page ID --to pagerduty|opsgenie|webhook --action trigger|ack|resolve [--key K] [--url U] [--live]
  rca bench --from-incidents    score root-cause analysis on resolved incidents' confirmed causes

Real labels from a real fleet:
  fleetops pull --from T [--to T] --prom URL [--loki URL] [--loki-query Q]… [--step 60] [--header 'Authorization: Bearer X']…
        a window of DCGM/AMD/vLLM/NCCL-Inspector series and kernel/NCCL logs from the fleet's own monitoring
        inside a cluster, "pull k8s [--every S]" reads its nodes, pods, events and DRA objects once (or every S seconds)
  fleetops backtest --labels postmortems.jsonl --prom URL [--loki URL] [--lookback 26h] [--weights W]
        pull each confirmed incident's window and score root-cause analysis on it (misses name the incident)
  fleetops gameday PLAN.json --allow FILE [--live] [--cooldown 900] [--prom URL --loki URL]
        run injections one after another on a TEST cluster (dry run unless --live), then score detection and diagnosis

Store format and upgrades (fleetops-store.json records the format; docs/UPGRADES.md):
  fleetops data migrate --plan [--json]   a dry run: the migrations from this store's format to this fleetops' format,
        and per kind how many day files and records each would change (keep/ and rollup-N/ too); writes nothing
  fleetops data migrate --apply [--backup DIR | --no-backup]   make the change: only day files that change are
        rewritten, each beside the old one and renamed over it; originals go to <store>/.migrate-backup/format-N first;
        a stopped run is finished by running it again (other commands refuse the store until then). Stop writers first.
        A store written by a newer fleetops is refused by every command.

Query (one typed catalog over the store; read-only; see docs/QUERY.md):
  fleetops query schema [--dataset X]   the datasets (one per record kind), each field's type, unit and whether it is
                                        a percentile or a cumulative counter, FOLLOW relations, and what THIS store
                                        holds: records, days, time range, sources and field fill rates
  fleetops query run (--query TEXT | --file F | --json-query F | --tree JSON) [--at T] [--max-rows N] [--max-scan N]
                     [--deadline-ms N] [--explain] [--html FILE]
        FROM dataset [AS a] | SINCE 1h | WHERE … | EXTEND … | SUMMARIZE n = count() BY … | SELECT … | SORT … | LIMIT n;
        --json-query (a file) and --tree (inline) take the JSON query tree (schemas/fleetops.query.tree.schema.json); --at sets the query clock
        (default: the dataset's latest record); budgets can only be lowered; --explain shows the plan, scans nothing;
        --html FILE writes the result as one standalone page (no script)
        FOLLOW holder|gpus|node|pool AS b: what a row names, at the row's own time, with b.certainty and b.via
        DEGRADATIONS metric [BY key] [THRESHOLD k]: windows above median + k × MAD, merged into episodes;
        DRIVERS metric FROM f1, f2 [BY key]: which fields moved with it (Spearman rho, lift in degraded windows)
  fleetops query ask "QUESTION" [--at T] [--max-rows N]   a plain-English question ("What is the TTFT in EU?",
        "When did TTFT degrade, and was it concurrency or context length?"): the queries it became, their results
        and a few sentences; no model and no network, names matched against the store, what it didn't understand listed
        --llm-endpoint URL --llm-model NAME [--llm-key-env VAR] [--llm fallback|always]: optional, off by default:
        where the patterns stop, an OpenAI-compatible model (OpenAI, LiteLLM, vLLM) writes the query from the catalog
        (no records sent); it is checked and run on the same engine, and marked model-written (docs/QUERY.md)
  fleetops query run NAME [--param k=v]...   a saved query (parameters bind as typed values, never as text)
  fleetops query snapshot --from T --to T --out FILE   normalized JSON for offline Infrascry (max 10 MiB / 50k records)
  fleetops query saved                  the saved queries, their parameters and text
  fleetops query demo [--store DIR]     load the synthetic two-site fleet and run three saved queries on it
  fleetops query ui [--port 9401] [--host 127.0.0.1] [--tokens FILE] [--cors-origin ORIGIN]... [--demo]
        Infrascry, the query page, in a browser (http://127.0.0.1:9401/query): datasets and coverage, saved queries
        with a form, an editor, results as a table, CSV/JSON export; read-only, only the query routes; fleetops serve
        has it at /query; --cors-origin (also FLEETOPS_CORS_ORIGINS) lets the hosted Infrascry page call this server
        --llm-endpoint/--llm-model/--llm-key-env/--llm (also FLEETOPS_LLM_*), on ui and serve: the Ask box's model
        fallback, server side; the key stays in the named environment variable and never reaches the page

Blast radius (one identity across DCGM, Kubernetes, DRA, NVSentinel, kernel logs, serving, flow control and the fabric):
  fleetops impact GPU-UUID|MIG-UUID|NODE/INDEX|NODE|pod:NAME|job:NAME|pool:NAME [--at T] [--lookback 24h]
        resolves the target to GPUs and nodes (UUIDs and PCI addresses from inventory), finds what runs there
        (placements, DCGM pod labels), the pools behind it and their remaining replicas, priority bands and tenants
        (flow records), the evidence in the window (logs by index, PCI or UUID; gpu-health states; device faults;
        the node's InfiniBand, RoCE or EFA links going down or erroring, with congestion shown as context),
        and one action: shift-first, drain, checkpoint-requeue, quarantine, watch or nothing to do

KV-cache memory tiers (DRAM servers, CXL, SSD, remote stores; import mooncake, lmcache, memtier or custom):
  fleetops memtier [--window 1h | --from T --to T] [--full-at 0.05] [--near-at 0.15]
        per server and tier: headroom, hit rate, evictions against capacity, failed allocations, slow reads, the pools
        that depend on it (named on import, or placed on its client nodes) with their TTFT, and one verdict:
        unhealthy, full, thrashing, slow, near-full, ok or no-data

Goodput (where training GPU-hours went; checkpoint interval advice):
  fleetops goodput [--from T] [--to T | --days 7] [--job J] [--targets targets.json] [--format md|html] [--out FILE]
        allocated GPU-hours per job, team and day split into productive, slow steps, data stalls, checkpoint saves,
        lost work, restarts, startup and idle; the fleet's interruption rate; the best checkpoint interval per job

Per-tenant SLA and goodput report (one page per tenant, built only from what the tenant's scope sees; docs/TENANT-REPORT.md):
  fleetops tenant-report [--tenants FILE] [--tenant NAME] [--month YYYY-MM | --from T --to T | --days 30] [--out DIR]
        per tenant: GPU-hours allocated, goodput, GPU-hours lost to failures on the provider's side (device, infra), the
        tenant's (app) or unknown; availability against the SLA target and the credit owed (tiers and price from FILE);
        the fleet incidents that hit the tenant's attempts. Without --tenants: one tenant per namespace

Tuning (what to change, the expected effect, and afterwards whether it worked):
  fleetops tune [--from T] [--to T | --days 7] [--targets targets.json] [--pools pools.json] [--format md|json] [--out F]
        ranked changes for training (checkpoint interval, input pipeline, slow nodes, restarts, communication),
        inference (KV cache, pool size and autoscaling with the Inference Sizer) and the fleet (flaky nodes, idle GPUs),
        each with its evidence, knobs, expected effect and its basis (measured, model, upper bound)
        pools.json: { "chat": { "model": "llama33-70b", "gpu": "H100", "gpus": 32 } }  (fleetops tune models lists ids)
  fleetops tune apply ID --by NAME [--at T] [--note TEXT]     record that a recommendation was applied
  fleetops tune verify [ID] [--before 7d] [--after 7d]         the metric before and after, a 95% interval, a verdict
  fleetops tune list                                           applied recommendations and their verdicts
  fleetops tune holdout --from T --split T --to T              recommend on [from, split), check on [split, to) that
                                                               the problem each names is still there (before changing anything)

Performance evidence graph (one agent request, from its spans down to the hardware):
  fleetops evidence TRACE_ID | --slowest [--service S] [--from T --to T] [--dot]
        the request's spans as a tree with self times and its critical path; for each LLM call, the pool, replica,
        node and GPUs it ran on, the pool's load, the GPUs' utilization and clocks, hard and soft events, NIC port
        errors, kernel profiles near it and changes in the day before; findings ranked by the time they explain.
        --dot prints the graph for Graphviz

Power (budgets per rack, PDU and site; which jobs a cap slows; caps planned and applied through approval):
  fleetops power report --budgets b.json [--from T --to T]     IT kW (p99, peak) per rack/PDU/row/site vs budget, headroom in nodes
  fleetops power jobs                                           each job's draw, how compute-bound it is, time at the limit, steps per kWh
  fleetops power predict --cap 70% | --cap 500W [--job J]       predicted slowdown and kW saved per job under a cap
  fleetops power fit                                            measure how clocks follow the power limit on your GPUs (α)
  fleetops power plan --budgets b.json [--save-kw N] [--max-slowdown 0.05] [--protect training] --out plan.json
        the caps that bring each group under budget at the least slowdown, queued for approval; then
        fleetops optimize advance --plan plan.json (applies, bakes, rolls back on a guard breach)
  fleetops power verify --plan plan.json                        measured kW saved and step slowdown against the prediction
  fleetops power demo                                           two racks, one over budget

Node admission and safe rollouts (a bad node or version stopped before it reaches a production job):
  tools/admit-node.sh [--burn-in 6h] --out admit.jsonl          on the node: versions, topology, DCGM diag, NCCL, SDC canary, GPU perf
  fleetops data import admission admit.jsonl
  fleetops admit pending                                         new nodes, nodes back from quarantine or repair
  fleetops admit check NODE [--policy p.json] [--record]         pass / fail / missing per check → admit, reject or incomplete
  fleetops admit apply NODE [--live]                             admit-node (needs approval) or reject-node (automatic), dry run unless --live
  fleetops qualify [NODE] [--sku S] [--failing] [--policy p.json]  every GPU's GEMM, HBM and host↔device throughput
        (tools/gpu-qualify.py) against the same SKU's GPUs elsewhere and its own last run: pass, slow, regressed, failed
  fleetops rollout plan --field driver --version V [--canary 2] [--waves 25%,100%] [--bake 6h] [--nodes REGEX] [--sku S]
        [--apply "ansible-playbook driver.yml -l {node} -e v={version}"] [--rollback "…"] --out rollout.json
        canary across racks, then waves, each queued for approval
  fleetops rollout advance --plan rollout.json [--live]           after each bake: new version vs old on failures, hard faults,
        NCCL bandwidth, step compute in the same jobs, TTFT; a regression rolls the wave back and halts
  fleetops rollout check --field driver --version V [--from T --to T]    the same comparison, ad hoc
  fleetops rollout status --plan rollout.json  ·  fleetops rollout demo [--good]

What an optimization is worth, before it is built (Amdahl over measured time, calibrated by past changes; docs/WHATIF.md):
  fleetops whatif SCOPE --speedup PART=FACTOR[,…] [--gpu-hour USD] [--gpus N] [--window 6h] [--record [--id ID] [--at T]]
        SCOPE is job:NAME or pool:NAME. Parts: kinds of kernel from the newest TraceLens profile (gemm, attention, …) or compute; comm, data (training);
        prefill, decode (serving). Gives step or service time before and after, capacity, GPU-hours and dollars a month,
        and, once predictions are verified, the share of predicted savings past changes delivered
  fleetops whatif verify [--id ID] [--window 6h]   measure recorded predictions before and after they shipped

Shadow upgrades (an infra change measured against the baseline at matched load before it ships; docs/SHADOW.md):
  fleetops shadow plan --baseline-config b.json --candidate-config c.json [--trace FILE | --baseline SEL --from T --to T]
        [--effect 0.03] [--rps R] --out plan.json          predicted effect (Inference Sizer) and requests needed to see it
  fleetops shadow replay --trace FILE|profile.json --baseline URL --candidate URL [--model M] [--speed 1] [--max-requests N]
        [--duration S] [--max-isl N --max-osl N] [--max-inflight 64] [--api-key-env VAR] [--out results.jsonl] [--live]
        the same requests to both endpoints at the same moments (dry run unless --live); results go to the store
  fleetops shadow answers --baseline URL --candidate URL [--prompts FILE] [--model M] [--live] --out answers.json
        greedy decoding on both: identical tokens, first divergence, log-probability drift
  fleetops shadow quality --tasks tasks.jsonl --baseline URL --candidate URL [--model M] [--max-drop 2] [--min-tasks 20]
        [--completions] [--concurrency 8] [--live] [--out quality.json]
        real tasks with pass checks on both: success rates paired by task; blocks a drop past --max-drop points
  fleetops shadow compare --results FILE | --baseline SEL --candidate SEL [--from T --to T]
        [--plan plan.json] [--answers answers.json] [--quality quality.json] [--baseline-gpus N --baseline-rate R --candidate-gpus N --candidate-rate R]
        [--baseline-nodes RE --candidate-nodes RE] [--gates gates.json]     matched-load verdict: promote, roll back, extend
        with --plan: a prediction off by more than 15% refits the candidate's sizer efficiencies into
        <store>/calibration/sizer.json (--calibration F; --no-recalibrate to skip), which plan, inference-sizer --calibration
        and harness-ledger economics --calibration read; a promoted change is recorded in <store>/shadow/promoted.jsonl
  fleetops shadow baseline save --name NAME --select SEL [--from T --to T]  ·  fleetops shadow baseline list
  fleetops shadow watch --name NAME --select SEL [--from T --to T]          drift of a service against its saved baseline
  fleetops shadow demo                                         a candidate that looks faster and isn't
  SEL: field=value or field~regex, comma-separated (variant=candidate, replica~vllm-new, pool=chat)
  From a canary's own metrics (vLLM in Prometheus: llm-d controlled deployments, Argo Rollouts, Flagger):
  fleetops shadow prom --prom URL --baseline 'M' --candidate 'M' [--select 'M'] [--lookback 3600 | --from T --to T]
        [--baseline-lookback S] [--step 60] [--prom-token-env VAR] [--save FILE] [--gates g.json]
        | --file saved.json | --demo      per-version windows judged at matched load (load per engine, prompt, cache)
  fleetops shadow serve --prom URL [--select 'M' --baseline 'M' --candidate 'M'] [--lookback 900] [--baseline-lookback 21600]
        [--port 9410] [--host H --tokens FILE | --no-auth]   the judge for Argo Rollouts (POST /verdict) and Flagger
        (POST /flagger/rollout, /flagger/confirm-promotion); deploy/shadow-gate/ has the manifests
  M: Prometheus label matchers, e.g. llm_isvc_name="chat-v2" or rollouts_pod_template_hash="6b9f",namespace="llm"
  An llm-d canary (two LLMInferenceServices in one routing group) stepped by the judge:
  fleetops shadow canary start --name N --namespace NS --group G --baseline ISVC --candidate ISVC [--steps 1,5,25,50,100]
        [--bake 600] [--live]                           the first weights (printed, or written with --live)
  fleetops shadow canary advance --name N --prom URL | --judge URL [--live]   rollback → weight 0 at once (with --live);
        promote → the next step is queued for a person; it is written by the next advance --live after approval
  fleetops shadow canary approve --name N --by NAME     a person approves the queued step   ·   canary status --name N

Serving (Inference Sizer both ways, and a one-command vLLM deployment on Kubernetes):
  fleetops serving models | gpus                               the catalog (ids, sizes, Hugging Face repos; GPU types)
  fleetops serving fit --gpu H100 --nodes 2 [--rate R] [--isl 2000 --osl 400] [--ttft 2 --tpot 0.05] [--rank largest|throughput]
        which models fit on that hardware, and how much load each carries within the targets
  fleetops serving capacity --model M --gpu G --nodes N | --gpus N [workload, targets]
        the most a model carries on given hardware: req/s (production and edge), concurrency, longest prompt, layout
  fleetops serving deploy --model M --gpu G (--nodes N | --gpus N | --rate R) [--name N] [--namespace serving]
        [--hf-secret SECRET] [--cache-pvc PVC] [--image IMG] [--autoscale [--prometheus URL]] [--create-namespace]
        [--from-pool P] [--out FILE] [--apply [--endpoint URL] [--wait 2400]] [--mode agg|disagg|auto]
        --mode disagg (or auto, when the sizer finds it smaller): prefill and decode pools on llm-d (DisaggregatedSet,
        NIXL KV transfer, the llm-d router chart); needs LeaderWorkerSet ≥ 0.11.1 and the InferencePool CRDs
        plan → Deployment or LeaderWorkerSet + Service (+ KEDA) → preflight; with --apply: apply, wait, smoke test, and
        register the pool for tune and the agent (<store>/serving/pools.json, targets.json). Without --apply: a dry run.
  fleetops serving delete NAME [--namespace serving] [--apply]

Kubernetes Dynamic Resource Allocation (no store; dra-health reads one with --store):
  fleetops dra FILE... [--json]
        from kubectl get resourceslices,resourceclaims,deviceclasses,pods -A -o json: GPUs and partitions free per node;
        claims holding a device no ResourceSlice publishes any more (a GPU off the bus, a driver restart); pending
        claims and whether any node could take them (needs N of a class on one node; the most free is M)
  fleetops dra-health FILE... [--store DIR] [--emit FILE] [--at T] [--lookback 24h] [--stuck 10m] [--json]
        from kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json: device taints (the driver's and
        DeviceTaintRules), tolerations and the health the kubelet reports per pod, against the store's evidence
        (gpu-health states, open NVSentinel faults, fatal XIDs, DCGM faults; by UUID, PCI address or node/index).
        Findings worst first, one action each: a pod on an Unhealthy device, a tolerated NoExecute taint or an eviction
        that does not finish, a faulty GPU nothing taints (--store), GPUs stranded by a taint, health Unknown.
        --emit writes a DeviceTaintRule per faulty untainted GPU, effect None (a dry run); nothing is applied
  fleetops dra-pools FILE... [--store DIR] [--emit FILE] [--driver D[,D…]] [--at T] [--max-age 1h] [--fail] [--json]
        from kubectl get resourcepoolstatusrequests -o json (Kubernetes 1.36+, KEP-5677): the control plane's own count
        per DRA pool and driver (total, allocated, available, unavailable, partitions, shareable capacity), with
        findings: failed or pending requests, incomplete pools, truncated lists, unavailable devices, stale snapshots,
        and with --store, nodes whose inventory has more GPUs than their pools publish. --emit writes one
        ResourcePoolStatusRequest per driver (--driver, or the ResourceSlices given); nothing is applied

NVSentinel self-check (no store):
  fleetops nvsentinel-selfcheck SCRAPE... [--before SCRAPE[,SCRAPE...]] [--at T] [--lag 15m] [--stall 10m] [--fail] [--json]
        from the NVSentinel components' /metrics (Prometheus text, one file per pod or a federate dump): whether its own
        pipeline loses, delays or refuses events, per stage. Detect: sends skipped with no platform connector, dropped
        events, DCGM probe hangs, a stalled metadata collector or NIC monitor, NIC port flaps inside the hold-down.
        Ingest: dropped Kubernetes writes for unhealthy events, refused senders. Follow: change streams out of reopen
        budget, behind --lag (default 900 s), lag unknown, never connected. Act: the breaker open, drains waiting, actions
        fault-remediation does not support, failed janitor actions. --before (the same file names, scraped earlier)
        turns counters into increases. --fail exits 3 on a critical or high finding

NVSentinel coverage (no store):
  fleetops nvsentinel-coverage FILE... [--at T] [--monitor REGEX] [--json]
        from kubectl get nodes -o json (and kubectl get pods -A -o json): which GPU nodes NVSentinel's GPU health
        monitor watches. Blind: nvidia.com/gpu.deploy.client left paused or false, no monitor pod, or one not Ready;
        at risk: DCGM 3.x (support removal due 2026-11-30); partial: NVLink with DCGM 4.7+ (no BER checks), the GPU
        Operator's dcgm or dcgm-exporter paused. Per node status, the share of GPUs blind, one action per finding

Serving groups their controllers stopped recovering (no store):
  fleetops recovery FILE... [--json]
        from kubectl get leaderworkersets,pods,events -A -o json and kubectl get dynamographdeployments,
        dynamocomponentdeployments -A -o json: LeaderWorkerSet groups that used up maxGroupRestarts (Degraded,
        ReplicaRestartBudgetExceeded: nothing comes back until the retained leader pod gets
        leaderworkerset.sigs.k8s.io/recover=true; the command per pod is given) or that cannot schedule
        (GroupUnschedulable), and Dynamo 1.8 graphs failed with component_crash_looping and components Available=False
        with ContainerCrashLooping. Per object, the GPUs left idle; one action per finding. Never annotates

ClusterProof contracts (what a GPU cluster provider promised a tenant, as a checked file; no store; docs/CLUSTERPROOF.md):
  fleetops contract validate FILE... [--strict] [--json]
        a contract (YAML or JSON, kind: clusterproof.contract, apiVersion: clusterproof.aiinfratools/v0): uptime per node
        and per cluster, delivered throughput, interconnect and storage bandwidth, stragglers, maintenance windows,
        exclusions and credits. Every error with its line: a missing or wrong unit, a negative value, an unknown term or
        field, a bad window, a straggler share out of range, a duplicate term or key, a credit for a term that does not
        exist. Exit 1 on an error (--strict: on a warning too). Schema: schemas/clusterproof.contract.schema.json
  fleetops contract explain FILE [--json]
        each term in plain English: the downtime a target allows per window, the share of the chip's catalog peak a
        throughput promise is, what is excluded and the credits owed; --json adds the terms in base units

Disaggregated prefill/decode serving on LeaderWorkerSet (no store):
  fleetops disagg FILE... [--json]
        from kubectl get disaggregatedsets -A -o json (or -o yaml): per set and role, replicas desired, ready and
        available, GPUs per replica and the engine's model, TP, block size and KV connector; findings worst first, each
        with one action: a role down (nothing serves), below its floor, GPUs stranded by the prefill:decode ratio,
        roles at different revisions mid-rollout, a stalled rollout or unsettled canary, and roles that cannot pair
        (model, --block-size, KV connector, kv_role, image)

ClusterProof evidence bundles (no store; format v0, docs/CLUSTERPROOF-EVIDENCE.md in the repository):
  fleetops proof add DIR --type burn-in|diag|collective|storage|throughput|inventory|availability|note --cluster C
        [--node N | --nodes N1,N2,…] [--device D] [--vendor nvidia|amd|gaudi|sambanova|neuron|tpu|other] [--sku S]
        --tool NAME [--tool-version V] [--command TEXT] --verdict pass|fail|info [--t T] [--measure k=v:unit,…]
        [--raw FILE,…] [--by NAME] [--from RECORD.json]
        append one hash-chained record to DIR/evidence.jsonl; raw tool output is kept in DIR/raw/ by its SHA-256
  fleetops proof verify DIR [--head HASH] [--json]
        check the bundle alone: every field, the chain (an edited, removed, inserted or reordered record), each raw
        file's digest, and with --head that nothing was cut from the end; prints the records and the head. Exit 1 on a problem

Silent data corruption (GPUs that compute wrong answers without an error):
  fleetops sdc [--from T] [--to T | --days 7] [--format md]
        replicas that disagree, failed canaries and replays, the first rank to go non-finite, gradient outliers →
        suspect GPUs, and for each job the checkpoint to resume from; run tools/sdc-canary.py on nodes to confirm

Kernels to the fleet (TraceLens reports; import with data import tracelens):
  fleetops kernels                      the profiles in the store
  fleetops kernels PROFILE [--top 5]    GPU time split, kinds of kernel, collectives, the ops furthest below roofline, and the
        node and GPUs it ran on against the fleet (clocks, throttling, faults): what to do, largest first
  fleetops kernels PROFILE --vs PROFILE two profiles (two nodes, or before and after an upgrade): what grew, and why —
        GPU clocks, one kind of kernel (with the version changes between them), exposed communication or the host

Live agent and dashboard (actions are dry runs unless --live AND the gpu-health policy has dryRun: false):
  fleetops agent [--interval 30] [--window 3600] [--state DIR] [--config gpu-health.json] [--agent-config agent.json]
        [--targets targets.json] [--prom URL [--loki URL]] [--page-to pagerduty|opsgenie|webhook --page-key K --page-url U]
        [--live] [--once]
        watch training and inference, diagnose what goes wrong, mitigate within the policy, verify, page when it can't
  fleetops agent status | log [--limit 50] | pause --by NAME | resume --by NAME | approve ID --by NAME | reject ID --by NAME
  fleetops serve --agent [agent options]   ingest, run the agent in-process, and serve the dashboard at /live
        (state defaults to <store>/agent; approving from the page needs a token with the approve role)

Multi-tenant QoS (llm-d / Inference Gateway flow control):
  fleetops qos [EPP-METRICS-FILE [--before FILE --window S]] [--pool P] [--to T] [--headroom 0.8]
        per pool and priority band: arrivals, dispatched, shed, wait; findings worst first: no endpoints (an outage, not
        backpressure), a band shed while a lower band is served, shedding below saturation (limits, not GPUs), past
        saturation (capacity), queue-TTL evictions, client cancels, a tenant shed out of proportion. Without a file:
        the store's latest window (data import epp)

  fleetops availability [--from T] [--to T] [--gateway G] [--slo 99.5] [--by day|hour|none] [--min-requests 200]
        availability per gateway model against an SLO: requests, failures, error budget spent, the worst days (or hours);
        models whose every request failed (never served: a wrong name, nothing deployed) and models below --min-requests
        are listed apart, not judged

Fault injection on a TEST cluster (dry-run unless --live; every target must be in the --allow file):
  fleetops inject list
  fleetops inject FAULT --allow FILE [--for S] [--live] [--expect RULE] --param value …   writes an injection label

Optimization with safe execution (rollback is automatic; applying a stage always needs approval):
  fleetops optimize candidates [--from T] [--to T] [--price 4] [--max-attempts 2] [--graph G [--trace-pool P [--trace-from T --trace-to T]] [--target 0.99]] [--out cands.json]
        candidate changes from gpu-health (right-size, scale-in, reclaim), rca (retry storms) and FleetScope (pool sizes)
  fleetops optimize plan --candidates cands.json --out plan.json [--save-pct 20] [--baseline-weekly $] [--max-risk medium]
        [--guards guards.json] [--deployments deploy.json] [--bake 1800] [--state DIR]
        pick a set that meets the goal, stage it, and queue every stage for approval in gpu-health's queue
  fleetops optimize advance --plan plan.json [--state DIR] [--config gpu-health.json] [--live]
        check the last stage's SLO guard (regression → roll back, no approval needed), then run the next approved stage
  fleetops optimize verify --plan plan.json [--days 7]     before/after GPU-hours and guard breaches → an optimization record
  Approve a stage with: gpu-health actions approve ID --by NAME --state DIR   (DIR defaults to <store>/rollouts/state)

Times (T) are ISO dates or epoch seconds. Common: --store DIR (default ./fleet-data), --backend jsonl|parquet (new stores;
parquet needs \`npm install --no-save @duckdb/node-api@2.0.1-r.1\` in fleetops/), --json.`;
