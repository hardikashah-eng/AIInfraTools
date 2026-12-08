# Keeping the model and hardware lists current

The Inference Sizer's catalog (`src/catalog.js`, `MODELS`) and the accelerator registry (`src/accelerators.js`) are
the lists behind every model and GPU menu in the repo:
- the Inference Sizer page and CLI;
- FleetScope's model menus, which take every catalog model FleetScope doesn't already have;
- harness-ledger's self-hosting economics;
- fleetops' power model and serving manifests.

They are refreshed weekly: a scheduled task looks for new open-weight models and inference chips and opens a pull
request against `main`. Anyone can do the same by hand with this checklist.

## Where figures come from

Use these sources, most trusted first:

1. The model's Hugging Face `config.json` and model card, or the vendor's spec page or datasheet.
2. The model's technical report.
3. Pages that reproduce the config with a link to it, such as SemiAnalysis InferenceX's model pages
   (`inferencex.semianalysis.com/model/...`), Sebastian Raschka's LLM Architecture Gallery, or cloud model libraries.

Rules:

- **Name the source.** Put it in `source`, and say in the comment above the entry where any figure that isn't in the
  config comes from.
- **Don't guess a missing figure.** Either leave the model out, or use the closest published figure and say so in the
  comment. For example, GLM-5.3's active parameters aren't published, so the GLM-5 lineage's 40B is used, and the
  comment says that.
- **Use dense chip figures.** Halve "with sparsity" numbers, and divide rack totals by the chip count. When a vendor
  publishes no board power, give the reported figure and say it is reported, not a spec-sheet value.
- **Prices are placeholders,** not quotes.

## Model fields beyond plain attention

| Field | Use it for | How to fill it |
| --- | --- | --- |
| `swaFrac`, `swaWindow` | Sliding-window layers (gpt-oss, Gemma, Muse Spark, Inkling, Ripple) | Share of layers that use a window, and the window in tokens |
| `linFrac`, `linStateMB` | Linear-attention layers (Kimi Delta Attention, Gated DeltaNet) | Share of such layers; state per layer per sequence = value heads × key dim × value dim × 4 bytes |
| `kvKeep` | Compressed attention (DeepSeek V4's CSA/HCA) | Average share of tokens whose KV is kept (V4: 1/4 and 1/128 on alternating layers ≈ 0.129) |
| `sparseTopK` | Sparse attention (DSA, GLM's IndexShare, MiniMax MSA, Qwen Sparse Attention, Mistral Large 4) | Tokens each query attends (the index top-k) |
| `globalKvHeads`, `globalHeadDim`, `kvShared` | Full-attention layers with their own KV shape (Gemma 4, Inkling) | KV heads and head dim on those layers (`num_global_key_value_heads`, `global_head_dim`); `kvShared` 1 when keys and values are one tensor there (`attention_k_eq_v`). `kvHeads` and `headDim` then describe the sliding-window layers |

A linear-attention layer holds a fixed state per sequence rather than KV per token. Its compute per token doesn't grow
with context. When a model mixes kinds that one entry can't hold exactly, size it on the kind that dominates at long
context and say what was approximated. Gemma 4 no longer needs that: its sliding-window layers (16 KV heads of 256) and
its full-attention layers (4 shared K=V heads of 512) each get their own shape.

N-gram embedding tables (Qwen4 35B-A3B's 20B) count in `total` but not in `active`: they are held with the weights but
looked up, not multiplied. The config doesn't give their size in a form the importer can trust, so an import says
they're missing and the figure comes from the model card.

`fromHFConfig` reads these from a config: `layer_types` with sliding or linear layers, `full_attention_interval`,
`linear_num_value_heads` and the linear head dims, the sparse top-k (`index_topk`, also nested as
`dsa_config.index_topk` in Kimi K3.1, Qwen4's `indexer_budget`, or MiniMax's `sparse_topk_blocks` × `sparse_block_size`,
also nested as `sparse_attention_config`), Gemma 4's global KV fields and `top_k_experts`, Inkling's `local_layer_ids` with `swa_num_key_value_heads`,
`swa_head_dim` and `sliding_window_size`, Amazon Ergo's `local_attention_window` with
`global_attention_every_n_layers`, and DeepSeek V4's `compress_ratios` (one shared KV head sized like MLA; a
layer with ratio 0 is counted as uncompressed).

The weekly check (`scripts/check-catalog.mjs`) compares each entry with its repo's `config.json`. An entry's
`alsoRepos` lists other repos with the same architecture (MiniMax M3.1 Flash is MiniMax M3's), so they aren't reported as new.
A repo looked at and left out goes in `REVIEWED` in that script, with the reason. The issue then lists it under
"Reviewed, not added" rather than as a new model.

## Checklist for an update

1. **Models:** find open-weight releases since the last update (Hugging Face trending, the labs' release notes,
   open-weight leaderboards) and their config values. Add each to `MODELS` with a stable `id`, and never rename an
   existing id: saved inputs and FleetScope graphs refer to them.
2. **Chips:** find announced or shipping accelerators with published memory, bandwidth and dense FLOPS. Add each to
   `ACCELERATORS` (see [ACCELERATORS.md](ACCELERATORS.md)), with a `match` that doesn't catch other SKUs.
3. **Tests:** add the new SKU names to `tests/accelerators.test.mjs`. Check any published KV-per-token figure in
   `inference-sizer/tests/attention.test.mjs`.
4. **Build and check:** run `npm run build` in `inference-sizer/` and `fleetscope/`. Then run `npm test` at the root,
   in `inference-sizer/` and in `fleetscope/`. Run `node scripts/schemas.mjs --update` if `sizer list` output changed.
5. **Changelog:** add a line under "Unreleased".

## Not in the lists yet, and why

| Item | Why it isn't in yet |
| --- | --- |
| AWS Trainium3 | Needs a Neuron vendor adapter: Kubernetes resource, exporter, vLLM image and a gpu-health profile |
| Google TPU 8i / 8t | Per-chip HBM, bandwidth and FP4 are published (8i: 288 GB, 8.6 TB/s, 10.1 PF FP4); FP8, BF16 and the GKE accelerator name are not |
| Intel GPU D-Series (Crescent Island) | Sampling only; 1.3 PF FP8 is a peak figure with no dense BF16 published; needs an Intel vendor adapter |
| Microsoft Maia 200 | Azure-only, no dense BF16 figure, and needs a vendor adapter |
| Axelera Titania | Not taped out yet (production planned for Q3 2027) |
| AWS Trainium3SR | An SRAM decode chip paired with Trainium3 (limited preview since 2026-12-01): AWS publishes no per-chip memory, bandwidth or FLOPS (512 GB SRAM and 41 PB/s are reported, unclear whether per chip or per system), and it needs the same Neuron vendor adapter as Trainium3 |
| DeepSeek V4.1 Flash | Active parameters are now published (8B per prompt token, 16B per output token), but it is a causal encoder-decoder with a separate 196B Engram memory, and only 4 layers compress their own KV (the rest share it): not a shape the sizer models |
| LongCat-2.5 | Two attention sublayers per block with cross-layer index reuse, identity experts and 135B of n-gram tables; MLA head dims and the released precision not found in a citable source |
| Inkling 2 Mini | Looped (24 stored layers run as 48): no field for layers that share weights, and the KV kept per loop pass is not published |
| TML d24 varloop (research) | Inkling 2 Mini's variable-loop counterpart (the middle 12 of 24 layers run 1 to 5 times): no field for shared-weight layers, and a research model by its card |
| MedGemma 2 E4B, Gemma 4 E2B/E4B | Per-layer embeddings (E4B: 4.5B effective, about 8B with them): no field for them. MedGemma 2 26B-A4B is in, as Gemma 4 26B-A4B's layout |
| GLM-5.4 | No open weights yet (API since 2026-12-02; Z.ai gives no date), and it is looped (28 of GLM-5's layers run twice): no field for layers that share weights |
| MiniMax M4 | No open weights yet (API since 2026-12-03, 2.74T total, 66B active): MiniMax has delayed the release and given no date |
| Ling-3.2-flash | 560B/25B, 63 Kimi Delta Attention and 9 gated MLA layers (weights 2026-12-07); hidden size, heads, the KDA state and MLA dims not found in a citable source yet |
| CellGemma | Built on Gemma 4 E4B, which has per-layer embeddings: no field for them |
| NVIDIA Rubin CPX | A prefill-only part: the sizer sizes one GPU type per deployment |
| MiniMax H3 Image PE | An image model, not served as an LLM |

### Weight-memory coverage

The Sizer is an estimate. Reports include `weightCoverage` with an `estimated` or `partial` status, known
`omissions`, and `verifiedFit: false`; a modeled layout is not proof that a checkpoint loads.
Hugging Face imports preserve known omitted n-gram, vision, and multi-token prediction weights in the
optional model field `weightOmissions`, including through spec-sheet export. The CLI, comparison output,
browser result, and copied summary show warnings for partial coverage. Check the complete checkpoint and
runtime allocation on the target before committing capacity.
