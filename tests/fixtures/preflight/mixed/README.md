# A mixed-vendor cluster, as `kubectl … -o json` would show it

Made-up objects for `aiinfra preflight --from tests/fixtures/preflight/mixed --namespace ai`: two CPU nodes, two
NVIDIA H100 nodes, two AMD MI300X nodes, two Intel Gaudi 3 nodes and one AWS Trainium2 node, each GPU pool tainted
with its vendor's key. dcgm-exporter, AMD's device-metrics-exporter and the Gaudi metric exporter run as DaemonSets;
Neuron Monitor does not. Namespace `ai` enforces pod security `baseline`. Node names, images and labels are
illustrative, not taken from a real cluster.
