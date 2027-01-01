// The causes a report may name. The list is public (the `codes` command prints it) and is longer than what the tasks
// use, so the list itself does not give an answer away. `rule` is the fleetops root-cause rule the cause falls under.
export const CODES = {
  'gpu-fell-off-bus': 'a GPU that drops off the PCIe bus (component: NODE)',
  'gpu-memory-failing': 'uncorrectable GPU memory errors that a reset will not clear (component: NODE)',
  'gpu-row-remap-pending': 'GPU memory row remap waiting for a reset; the GPU is otherwise good (component: NODE)',
  'gpu-thermal-throttle': 'a GPU slowed by its own temperature (component: NODE)',
  'gpu-silent-corruption': 'a GPU that computes wrong numbers without an error (component: NODE)',
  'pcie-degraded': 'a GPU on a PCIe link below its rated speed or width (component: NODE)',
  'nvlink-hardware': 'a broken NVLink or NVSwitch (component: NODE)',
  'switch-fault': 'a failing network switch (component: SWITCH)',
  'link-errors': 'one bad network cable or port (component: SWITCH/PORT)',
  'power-feed-loss': 'a rack or PDU without full power (component: PDU)',
  'storage-target-failing': 'a storage target that is itself broken (component: OST)',
  'noisy-neighbor': 'another job using up a shared resource (component: JOB that causes it)',
  'quota-exhausted': 'a storage quota that is used up (component: PROJECT)',
  'stale-mount': 'a file system mount that no longer works on some nodes (component: NODE,NODE)',
  'driver-regression': 'a driver version that breaks jobs (component: VERSION)',
  'fabricmanager-mismatch': 'NVIDIA fabric manager and driver versions that do not match (component: NODE)',
  'config-change': 'a change in the config repository (component: COMMIT)',
  'bad-release': 'a faulty application image or model release (component: COMMIT)',
  'capacity-shortfall': 'more demand than the replicas can serve (component: DEPLOYMENT)',
  'healthcheck-misconfigured': 'a node health check that fails good nodes (component: COMMIT)',
  'monitoring-outage': 'missing or wrong monitoring data while the fleet is fine (component: COMMIT)',
  'job-code-bug': "a bug in the job's own code (component: JOB)",
  'job-out-of-memory': 'a job that runs out of host memory (component: JOB)',
  'no-fault': 'nothing is wrong (component: none)',
};
export const TEAMS = ['hardware', 'network', 'facilities', 'storage', 'owner'];
