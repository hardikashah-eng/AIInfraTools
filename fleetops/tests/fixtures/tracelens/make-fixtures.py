# Writes TraceLens-shaped report fixtures (the sheets and columns of generate_perf_report_pytorch) with pandas,
# as TraceLens itself does: a CSV directory (profile A) and an .xlsx workbook (profile B).
import os, sys, pandas as pd
out = sys.argv[1]
def report(gemm_ms, attn_ms, elem_ms, comm_exposed, idle):
    comp = gemm_ms + attn_ms + elem_ms
    total = comp + comm_exposed + idle
    tl = pd.DataFrame({'type': ['computation_time', 'exposed_comm_time', 'exposed_memcpy_time', 'busy_time', 'idle_time', 'total_comm_time', 'total_memcpy_time', 'total_time'],
                       'time ms': [comp, comm_exposed, 0.0, comp + comm_exposed, idle, comm_exposed * 3, 0.4, total]})
    tl['percent'] = tl['time ms'] / total * 100
    cats = pd.DataFrame({'op category': ['GEMM', 'SDPA_fwd', 'elementwise'], 'Count': [960, 160, 2400], 'total_direct_kernel_time_ms': [gemm_ms, attn_ms, elem_ms]})
    cats['Percentage (%)'] = cats['total_direct_kernel_time_ms'] / comp * 100
    cats['Cumulative Percentage (%)'] = cats['Percentage (%)'].cumsum()
    ops = pd.DataFrame({'name': ['aten::mm', 'aten::_scaled_dot_product_flash_attention', 'aten::add'], 'total_direct_kernel_time_sum': [gemm_ms * 1000, attn_ms * 1000, elem_ms * 1000], 'Count': [960, 160, 2400], 'total_direct_kernel_time_ms': [gemm_ms, attn_ms, elem_ms]})
    ops['Percentage (%)'] = ops['total_direct_kernel_time_ms'] / comp * 100
    ops['Cumulative Percentage (%)'] = ops['Percentage (%)'].cumsum()
    ks = pd.DataFrame({'Parent op category': ['GEMM', 'SDPA_fwd'], 'Parent cpu_op': ['aten::mm', 'aten::_scaled_dot_product_flash_attention'], 'Kernel name': ['Cijk_Alik_Bljk_BBS_BH_MT256x256x64', 'attn_fwd'], 'Kernel stream': [7, 7],
                       'Kernel duration (µs)_sum': [gemm_ms * 1000, attn_ms * 1000], 'Kernel duration (µs)_count': [960, 160], 'Kernel duration (µs)_mean': [gemm_ms * 1000 / 960, attn_ms * 1000 / 160],
                       'Kernel duration (µs)_min': [1.0, 2.0], 'Kernel duration (µs)_max': [90.0, 400.0]})
    ks['Percent of kernels time (%)'] = ks['Kernel duration (µs)_sum'] / (comp * 1000) * 100
    ks['Percent of total time (%)'] = ks['Kernel duration (µs)_sum'] / (total * 1000) * 100
    gemm = pd.DataFrame({'name': ['aten::mm', 'aten::mm'], 'param: M': [8192, 8192], 'param: N': [28672, 8192], 'param: K': [8192, 8192], 'Compute Spec': ['matrix_bf16', 'matrix_bf16'],
                         'GFLOPS': [3848.3, 1099.5], 'Data Moved (MB)': [704.6, 402.7], 'FLOPS/Byte': [5461.3, 2730.7],
                         'Kernel Time (µs)_sum': [gemm_ms * 700, gemm_ms * 300], 'Kernel Time (µs)_mean': [gemm_ms * 700 / 480, gemm_ms * 300 / 480],
                         'TFLOPS/s_mean': [520.0 * 45 / gemm_ms, 610.0 * 45 / gemm_ms], 'TB/s_mean': [0.9, 2.2], 'Pct Roofline_mean': [100 * 0.40 * 45 / gemm_ms, 100 * 0.47 * 45 / gemm_ms]})
    sdpa = pd.DataFrame({'name': ['aten::_scaled_dot_product_flash_attention'], 'Input Dims': ['((8, 64, 4096, 128), (8, 8, 4096, 128))'], 'Compute Spec': ['matrix_bf16'], 'Kernel Time (µs)_sum': [attn_ms * 1000],
                         'TFLOPS/s_mean': [410.0], 'TB/s_mean': [1.1], 'Pct Roofline_mean': [72.0]})
    coll = pd.DataFrame({'rank': [0], 'Process Group Name': ['0'], 'Process Group Ranks': ['[0, 1, 2, 3, 4, 5, 6, 7]'], 'Collective name': ['allreduce'], 'Group size': [8], 'dtype': ['BFloat16'],
                         'In msg nelems': [67108864], 'Out msg nelems': [67108864], 'In split size': [''], 'Out split size': [''], 'stream': [15], 'In msg size (MB)_first': [128.0], 'Out msg size (MB)_first': [128.0],
                         'dur_sum': [comm_exposed * 3 * 1000], 'dur_mean': [comm_exposed * 3 * 1000 / 40], 'dur_std': [12.0], 'dur_min': [300.0], 'dur_max': [900.0], 'operation_count': [40]})
    return {'gpu_timeline': tl, 'ops_summary_by_category': cats, 'ops_summary': ops, 'kernel_summary': ks, 'GEMM': gemm, 'SDPA_fwd': sdpa, 'coll_analysis': coll}
a = report(45.0, 18.0, 9.0, 6.0, 4.0)
d = os.path.join(out, 'llama-node1-before'); os.makedirs(d, exist_ok=True)
for k, df in a.items(): df.to_csv(os.path.join(d, f'{k}.csv'), index=False)
b = report(58.5, 18.4, 9.1, 6.2, 4.1)   # GEMM 30% slower, the rest about the same
with pd.ExcelWriter(os.path.join(out, 'llama-node2-after.xlsx')) as w:
    for k, df in b.items(): df.to_excel(w, sheet_name=k, index=False)
