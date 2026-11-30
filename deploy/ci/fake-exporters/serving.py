#!/usr/bin/env python3
"""CI only: stand-ins for a vLLM server (:8000) and a LiteLLM proxy (:4000) whose /metrics counters grow with time,
as real ones do under steady load: 4 requests/s of 2,000 prompt and 200 output tokens on vLLM, 3 requests/s on
LiteLLM, with per-user and per-key labels (which the collector must drop before sending). Metric names are vLLM v1's
and LiteLLM's (litellm/integrations/prometheus.py).

    python3 deploy/ci/fake-exporters/serving.py [--vllm-port 8000] [--litellm-port 4000]
"""
import argparse, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

T0 = time.time()

def cum(n, fracs):
    return [(le, round(n * f)) for le, f in fracs]

def vllm():
    n = int(4 * (time.time() - T0)); m = 'model_name="llama31-8b"'
    out = [f'vllm:request_success_total{{{m},finished_reason="stop"}} {n}',
           f'vllm:prompt_tokens_total{{{m}}} {n * 2000}', f'vllm:prompt_tokens_cached_total{{{m}}} {n * 1200}', f'vllm:generation_tokens_total{{{m}}} {n * 200}',
           f'vllm:num_requests_running{{{m}}} 12', f'vllm:num_requests_waiting{{{m}}} 0', f'vllm:kv_cache_usage_perc{{{m}}} 0.4']
    for le, c in cum(n, [('0.05', .1), ('0.1', .5), ('0.25', .9), ('0.5', .97), ('1.0', .99), ('+Inf', 1)]):
        out.append(f'vllm:time_to_first_token_seconds_bucket{{{m},le="{le}"}} {c}')
    for le, c in cum(n, [('0.01', .2), ('0.02', .8), ('0.05', .98), ('0.1', 1), ('+Inf', 1)]):
        out.append(f'vllm:request_time_per_output_token_seconds_bucket{{{m},le="{le}"}} {c}')
    return '\n'.join(out) + '\n'

def litellm():
    n = int(3 * (time.time() - T0)); half = n // 2
    rows = []
    for user, k in (('alice', half), ('bob', n - half)):   # per-user series: summed by fleetops, labels dropped
        lab = f'requested_model="gpt-5-mini",hashed_api_key="key-{user}",user="{user}",team="t1",end_user="",status_code="200"'
        rows += [f'litellm_proxy_total_requests_metric_total{{{lab}}} {k}',
                 f'litellm_input_tokens_metric_total{{{lab},model="gpt-5-mini"}} {k * 3000}',
                 f'litellm_output_tokens_metric_total{{{lab},model="gpt-5-mini"}} {k * 150}',
                 f'litellm_input_cached_tokens_metric_total{{{lab},model="gpt-5-mini"}} {k * 2400}',
                 f'litellm_spend_metric_total{{{lab},model="gpt-5-mini"}} {k * 0.0011:.4f}']
        for le, c in cum(k, [('0.25', .3), ('0.5', .7), ('1.0', .95), ('2.5', 1), ('+Inf', 1)]):
            rows.append(f'litellm_llm_api_time_to_first_token_metric_bucket{{{lab},le="{le}"}} {c}')
        for le, c in cum(k, [('0.5', .2), ('1.0', .6), ('2.5', .95), ('5.0', 1), ('+Inf', 1)]):
            rows.append(f'litellm_request_total_latency_metric_bucket{{{lab},le="{le}"}} {c}')
    rows.append(f'aiinfra_prefix_breaks_total{{cause="system-dynamic",model="gpt-5-mini"}} {n // 10}')
    return '\n'.join(rows) + '\n'

def serve(port, body):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            b = body().encode()
            self.send_response(200); self.send_header('Content-Type', 'text/plain; version=0.0.4'); self.end_headers(); self.wfile.write(b)
        def log_message(self, *a): pass
    ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()

if __name__ == '__main__':
    a = argparse.ArgumentParser(); a.add_argument('--vllm-port', type=int, default=8000); a.add_argument('--litellm-port', type=int, default=4000)
    o = a.parse_args()
    threading.Thread(target=serve, args=(o.vllm_port, vllm), daemon=True).start()
    serve(o.litellm_port, litellm)
