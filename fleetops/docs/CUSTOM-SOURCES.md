# Your own tools

fleetops reads the common sources out of the box (DCGM, Kubernetes, Slurm, vLLM, llm-d, perfquery, `ethtool -S`, UFM, SONiC and others; `fleetops data import --help` lists them). For anything else (an in-house collector, a vendor fabric manager's export, a memory appliance, a CMDB), write a short mapping file instead of code:

```bash
fleetops data import custom ports.json --map ufm-ports.map.yaml --dry-run   # shows what it would store, stores nothing
fleetops data import custom ports.json --map ufm-ports.map.yaml             # stores the records
```

A serving stack that emits the OpenTelemetry GenAI metric names (`gen_ai.server.*`, `gen_ai.client.inference.*`) needs
no mapping: `fleetops data import genai FILE` reads them as `serving` or `gateway` records ([GENAI-METRICS.md](GENAI-METRICS.md)).

The records go into the same store as the built-in sources, so RCA, `fleetops impact`, the reports and the MCP tools use them. Each record is checked against its kind's required fields. Rows that fail are skipped and reported with their row number and the reason. Importing the same file again stores nothing new.

## The mapping

```yaml
kind: port                 # any record kind: device, inventory, port, storage, change, serving, log, …
format: json               # json | jsonl | csv | prometheus; by default from the file's extension or content
records: data.ports        # json: dot path to the array of rows (default: the document, or its only array)
source: ufm-export         # stored as each record's `source` (default: custom)
fields:                    # record field ← the row
  switch: device.name                       # dot path (CSV: the column name, spaces allowed)
  port: { from: port_num, type: number }    # types: number, string, time, bool
  t: { from: timestamp, type: time }        # epoch s or ms, or an ISO time
  symbolErrors: { from: counters.symbol_err, type: number, default: 0 }
  rxBytes: { from: counters.rx_kb, type: number, scale: 1024 }
  state: { from: oper_state, map: { '1': up, '2': down } }
  site: { value: dc-west }                  # a constant
where: { field: enabled, equals: 'true' }   # or  in: [a, b]
```

A mapping without a `t` field uses `--t`, or the file's modification time.

The required fields of each kind are listed in `src/schema.mjs`: `port` needs `switch` and `port`, `storage` needs `target`, `device` needs `node` and `gpu`, and `change` needs `kind` and `target`. A mapping that doesn't map them is refused before it reads any rows. [DATA-LAYER.md](DATA-LAYER.md) describes the fields each kind can carry.

## Prometheus text

For a `/metrics` page or a saved scrape, name the labels that identify a record and the metrics that become its fields. Each distinct set of label values becomes one record:

```yaml
kind: port
source: roce-exporter
labels: { switch: instance, port: ifindex }
metrics:
  roce_pfc_pause_rx_total: pfcPause
  roce_ecn_marked_total: ecnMarked
  roce_cnp_sent_total: cnpSent
fields:
  port: { from: port, type: number }
```

Series missing one of the labels, and metrics not listed, are skipped. For a Prometheus server's `query_range` output of switch counters, `fleetops data import fabric-prom` already does this.

## Examples

`examples/custom/` has a fabric manager's port export with its mapping (`ufm-ports.*`) and a RoCE exporter mapping (`roce-prom.map.yaml`). Try one with `--dry-run`.
