"""Tinker -> vLLM Inkling2 unmerged LoRA converter and Hopper SM90 MoE LoRA hook.

Tinker exports Inkling-2-Mini LoRA adapters with Megatron keys
(`language_model.layers.N.mlp.experts.{w1,w2,w3}.lora_{A,B}.weight` where
w1/w3 share A across experts as `[1, r, hidden]` and w2 shares B as
`[1, hidden, r]`). vLLM's `Inkling2` LoRA layer (`vllm/models/inkling2/nvidia/lora.py`)
expects checkpoint keys (`model.llm.layers.N...`), fused interleaved
`mlp.experts.w13_weight` (`[E, 2r, hidden]` / `[E, 2*inter, 2r]`),
`mlp.experts.w2_weight`, and `lm_head`.

On Hopper (H100, SM90), vLLM's `HummingExperts` runs BF16 activations for both
`w13` and `w2` GEMMs, so adding per-expert LoRA deltas right after each GEMM
preserves full unmerged LoRA precision on top of the unmodified 20 GB NVFP4/MXFP8
base checkpoint without merging or re-quantizing.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any


def convert_tinker_inkling2_lora(
    tinker_dir: Path,
    out_dir: Path,
    *,
    dtype: str = "bfloat16",
    base_model: str | None = None,
    base_revision: str | None = None,
) -> dict[str, Any]:
    """Convert a Tinker Inkling-2-Mini LoRA directory into vLLM PEFT format.

    Returns a manifest dict with tensor counts, rank metadata, and SHA-256 of
    the converted `adapter_model.safetensors`.
    """
    import torch
    from safetensors import safe_open
    from safetensors.torch import save_file

    dtype_map = {"bfloat16": torch.bfloat16, "float32": torch.float32}
    if dtype not in dtype_map:
        raise ValueError(f"unsupported LoRA conversion dtype: {dtype!r}")
    out_dtype = dtype_map[dtype]

    src_cfg = json.loads((tinker_dir / "adapter_config.json").read_text())
    rank = int(src_cfg["r"])
    alpha = float(src_cfg["lora_alpha"])
    src_path = tinker_dir / "adapter_model.safetensors"

    with safe_open(str(src_path), framework="pt", device="cpu") as af:
        keys = set(af.keys())
        stems: dict[str, tuple[str, str]] = {}
        for key in sorted(keys):
            if key.endswith(".lora_A.weight"):
                stem = key[: -len(".lora_A.weight")]
                b_key = f"{stem}.lora_B.weight"
                if b_key not in keys:
                    raise RuntimeError(f"missing matching LoRA B tensor for {key}")
                stems[stem] = (key, b_key)
            elif not key.endswith(".lora_B.weight"):
                raise RuntimeError(f"unexpected adapter tensor: {key}")
        if len(stems) * 2 != len(keys):
            raise RuntimeError("unmatched lora_B tensors in Tinker adapter")

        out_tensors: dict[str, torch.Tensor] = {}
        target_modules: set[str] = set()
        seen_w3: set[str] = set()

        for stem in sorted(stems):
            if stem in seen_w3:
                continue
            a_key, b_key = stems[stem]
            if stem == "language_model.lm_head":
                out_tensors["base_model.model.lm_head.lora_A.weight"] = (
                    af.get_tensor(a_key).to(out_dtype).contiguous()
                )
                out_tensors["base_model.model.lm_head.lora_B.weight"] = (
                    af.get_tensor(b_key).to(out_dtype).contiguous()
                )
                target_modules.add("lm_head")
                continue

            if not stem.startswith("language_model.layers."):
                raise RuntimeError(f"unsupported Inkling2 LoRA stem: {stem}")

            rest = stem[len("language_model.") :]
            if ".mlp.experts." in rest:
                prefix, proj = rest.rsplit(".", 1)
                if proj == "w1":
                    w3_stem = f"{stem[:-2]}w3"
                    if w3_stem not in stems:
                        raise RuntimeError(f"missing matching w3 LoRA for {stem}")
                    seen_w3.add(w3_stem)
                    a1 = af.get_tensor(a_key)
                    b1 = af.get_tensor(b_key)
                    a3 = af.get_tensor(stems[w3_stem][0])
                    b3 = af.get_tensor(stems[w3_stem][1])
                    num_experts = max(a1.shape[0], b1.shape[0], a3.shape[0], b3.shape[0])
                    a1_exp = a1.expand(num_experts, -1, -1)
                    a3_exp = a3.expand(num_experts, -1, -1)
                    b1_exp = b1.expand(num_experts, -1, -1)
                    b3_exp = b3.expand(num_experts, -1, -1)
                    # Exact rank-2r block-diagonal fusion matching w13_weight's
                    # interleaved rows (w1 on even rows, w3 on odd rows):
                    #   A = [A1; A3]           [E, 2r, hidden]
                    #   B[0::2, :r] = B1       [E, inter, r]
                    #   B[1::2, r:] = B3       [E, inter, r]
                    w13_a = torch.cat([a1_exp, a3_exp], dim=1).to(out_dtype).contiguous()
                    r1, r3 = a1.shape[1], a3.shape[1]
                    inter = b1.shape[1]
                    w13_b = torch.zeros(
                        (num_experts, 2 * inter, r1 + r3), dtype=out_dtype
                    )
                    w13_b[:, 0::2, :r1] = b1_exp.to(out_dtype)
                    w13_b[:, 1::2, r1:] = b3_exp.to(out_dtype)
                    base = f"base_model.model.model.llm.{prefix}.w13_weight"
                    out_tensors[f"{base}.lora_A.weight"] = w13_a
                    out_tensors[f"{base}.lora_B.weight"] = w13_b.contiguous()
                    target_modules.add("w13_weight")
                elif proj == "w3":
                    raise RuntimeError(f"missing matching w1 LoRA for {stem}")
                elif proj == "w2":
                    a2 = af.get_tensor(a_key)
                    b2 = af.get_tensor(b_key)
                    num_experts = max(a2.shape[0], b2.shape[0])
                    base = f"base_model.model.model.llm.{prefix}.w2_weight"
                    out_tensors[f"{base}.lora_A.weight"] = (
                        a2.expand(num_experts, -1, -1).to(out_dtype).contiguous()
                    )
                    out_tensors[f"{base}.lora_B.weight"] = (
                        b2.expand(num_experts, -1, -1).to(out_dtype).contiguous()
                    )
                    target_modules.add("w2_weight")
                else:
                    raise RuntimeError(f"unsupported expert projection: {stem}")
            else:
                leaf = rest.rsplit(".", 1)[-1]
                base = f"base_model.model.model.llm.{rest}"
                out_tensors[f"{base}.lora_A.weight"] = (
                    af.get_tensor(a_key).to(out_dtype).contiguous()
                )
                out_tensors[f"{base}.lora_B.weight"] = (
                    af.get_tensor(b_key).to(out_dtype).contiguous()
                )
                target_modules.add(leaf)

    out_dir.mkdir(parents=True, exist_ok=True)
    out_weights = out_dir / "adapter_model.safetensors"
    save_file(out_tensors, str(out_weights))

    converted_cfg = {
        "peft_type": "LORA",
        "task_type": "CAUSAL_LM",
        "inference_mode": True,
        "bias": "none",
        "r": rank,
        "lora_alpha": alpha,
        "rank_pattern": {"w13_weight": 2 * rank},
        "alpha_pattern": {"w13_weight": 2 * alpha},
        "target_modules": sorted(target_modules),
        "fan_in_fan_out": False,
        "lora_dropout": 0.0,
        "use_rslora": False,
    }
    (out_dir / "adapter_config.json").write_text(
        json.dumps(converted_cfg, indent=2, sort_keys=True)
    )

    digest = hashlib.sha256()
    with out_weights.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 22), b""):
            digest.update(chunk)

    manifest = {
        "adapter_dir": str(out_dir),
        "converted_sha256": digest.hexdigest(),
        "dtype": dtype,
        "source_tensors": len(keys),
        "converted_tensors": len(out_tensors),
        "r": rank,
        "max_lora_rank": 2 * rank,
        "lora_alpha": alpha,
        "target_modules": sorted(target_modules),
        **({"base": base_model} if base_model is not None else {}),
        **({"base_revision": base_revision} if base_revision is not None else {}),
    }
    (out_dir / "lora-manifest.json").write_text(json.dumps(manifest, indent=2))
    return manifest


def sort_flat_expert_rows(
    flat_ids: Any,
    num_experts: int,
) -> tuple[Any, Any]:
    """CUDA-graph-safe sort of flat `[T*topk]` expert ids into `(perm, offsets)`.

    Entries equal to `-1` (padding or non-local experts) are sorted to the tail
    past `offsets[num_experts]` so `grouped_gemm` ignores them.
    """
    import torch

    sentinel = torch.where(
        flat_ids >= 0,
        flat_ids,
        torch.full_like(flat_ids, num_experts),
    )
    perm = torch.argsort(sentinel)
    sorted_ids = sentinel[perm].to(torch.int64)
    counts = torch.zeros(num_experts + 1, dtype=torch.int32, device=flat_ids.device)
    counts.scatter_add_(
        0, sorted_ids, torch.ones_like(sorted_ids, dtype=torch.int32)
    )
    offsets = torch.zeros(num_experts + 1, dtype=torch.int32, device=flat_ids.device)
    torch.cumsum(counts[:num_experts], 0, out=offsets[1:])
    return perm.to(torch.int32), offsets


def apply_flat_expert_lora(
    out_flat: Any,
    x: Any,
    lora_a: Any,
    lora_b: Any,
    row_mask_sorted: Any,
    perm: Any,
    offsets: Any,
    topk: int,
    *,
    gather_from_tokens: bool,
    grouped_gemm_fn: Any,
) -> None:
    """Add per-expert LoRA deltas into flat `[T*topk, out_dim]` tensor in place.

    `lora_a`: `[E, r, in_dim]`, `lora_b`: `[E, out_dim, r]`.
    `row_mask_sorted`: `[T*topk]` scalar mask (1.0 when slot active and valid,
    0.0 else) aligned to expert-sorted `perm` order.
    """
    num_rows = out_flat.shape[0]
    if gather_from_tokens:
        shrunk = grouped_gemm_fn(x, lora_a, perm, offsets, num_rows, topk, True)
    else:
        x_sorted = x[perm.long()].contiguous()
        shrunk = grouped_gemm_fn(x_sorted, lora_a, perm, offsets, num_rows, 1, False)
    shrunk.mul_(row_mask_sorted[:, None])
    delta_sorted = out_flat.new_zeros((num_rows, lora_b.shape[1]))
    grouped_gemm_fn(
        shrunk, lora_b, perm, offsets, num_rows, 1, False, out=delta_sorted
    )
    out_flat.index_add_(0, perm.long(), delta_sorted)


_H100_LORA_INSTALLED = False


def install_h100_inkling2_moe_lora() -> None:
    """Enable unmerged MoE LoRA on Hopper SM90 (`HummingExperts`) in vLLM.

    Idempotent. Safe to call in both the engine parent and worker processes
    (must run before `AsyncEngineArgs` / model construction).
    """
    global _H100_LORA_INSTALLED
    if _H100_LORA_INSTALLED:
        return

    import torch
    from vllm.lora.layers import BaseLayerWithLoRA
    from vllm.models.inkling2.nvidia import attention as inkling_attn
    from vllm.models.inkling2.nvidia import lora as inkling_lora
    from vllm.models.inkling2.nvidia import moe as inkling_moe
    from vllm.models.inkling2.nvidia.model import Inkling2ForConditionalGeneration
    from vllm.models.inkling2.nvidia.ops.grouped_gemm import grouped_gemm
    from vllm.models.inkling2.nvidia.ops.moe_sm90 import HummingExperts, swiglu

    # Allow Inkling2MoEWithLoRA to wrap Inkling2MoE on Hopper HummingExperts,
    # and expose lm_head for LoRA when enable_lora_embedding_modules=True.
    inkling_moe.Inkling2Experts.supports_lora = True
    Inkling2ForConditionalGeneration.embedding_modules = {
        **Inkling2ForConditionalGeneration.embedding_modules,
        "lm_head": "lm_head",
    }

    # Replace Inkling2's multi-slice Punica Triton attention LoRA path with an
    # exact, deterministic cuBLAS implementation: vLLM 0.36.0's SM90 Triton
    # shrink/expand kernels corrupt multi-slice `qkvr` (4- and 6-slice) LoRA
    # outputs across repeated identical calls.
    def exact_add_linear_lora(
        layer: Any,
        out: torch.Tensor,
        x: torch.Tensor,
        slices: Any | None = None,
    ) -> None:
        if not isinstance(layer, BaseLayerWithLoRA):
            return
        slice_list = (
            list(range(len(layer.output_slices))) if slices is None else list(slices)
        )
        tokens = x.shape[0]
        token_lora = layer.punica_wrapper._token_lora_indices[:tokens]
        col = 0
        for idx in slice_list:
            size = layer.output_slices[idx]
            a_all = layer.lora_a_stacked[idx]
            b_all = layer.lora_b_stacked[idx]
            target = out[:, col : col + size]
            for slot in range(a_all.shape[0]):
                mask = (token_lora == slot).to(x.dtype)
                shrunk = torch.matmul(x, a_all[slot, 0].T)
                shrunk.mul_(mask[:, None])
                delta = torch.matmul(shrunk, b_all[slot, 0].T)
                target.add_(delta)
            col += size

    inkling_lora.add_linear_lora = exact_add_linear_lora
    inkling_attn.add_linear_lora = exact_add_linear_lora

    orig_humming_call = HummingExperts.__call__

    def humming_call_with_lora(
        self: Any,
        x: torch.Tensor,
        ids: torch.Tensor,
        weights: torch.Tensor,
        src2dst: torch.Tensor,
        num_global_experts: int,
        gate_cap: float,
        up_cap: float,
        lora: Any | None = None,
    ) -> torch.Tensor:
        if lora is None:
            return orig_humming_call(
                self, x, ids, weights, src2dst, num_global_experts, gate_cap, up_cap
            )
        if self.num_experts != num_global_experts:
            raise NotImplementedError(
                "H100 Inkling2 HummingExperts LoRA requires ep_size == 1"
            )
        tokens, topk = ids.shape
        rows = tokens * topk
        valid_rows = rows
        block_m = {name: self._block_m(name, valid_rows) for name in ("w13", "w2")}
        from vllm.model_executor.layers.fused_moe.moe_align_block_size import (
            moe_align_block_size,
        )

        alignments = {
            size: moe_align_block_size(
                ids, size, self.num_experts, ignore_invalid_experts=True
            )[:3]
            for size in set(block_m.values())
        }
        perm, offsets = sort_flat_expert_rows(ids.reshape(-1), self.num_experts)

        # Compute per-slot masks in expert-sorted order matching Inkling2MoEWithLoRA.
        token_lora = lora.punica_wrapper._token_lora_indices[:tokens]
        row_lora = token_lora[(perm.long() // topk)]
        slots = torch.arange(lora.max_loras, device=x.device)
        row_masks = (row_lora[None, :] == slots[:, None]).to(x.dtype)

        gate_up = self._gemm(
            "w13", x, rows, alignments[block_m["w13"]], topk, valid_rows
        )
        for slot in range(lora.max_loras):
            apply_flat_expert_lora(
                gate_up,
                x,
                lora.lora_a_stacked[0][slot],
                lora.lora_b_stacked[0][slot],
                row_masks[slot],
                perm,
                offsets,
                topk,
                gather_from_tokens=True,
                grouped_gemm_fn=grouped_gemm,
            )

        activated = swiglu(gate_up, weights, src2dst, gate_cap, up_cap)
        del gate_up

        down = self._gemm(
            "w2", activated, rows, alignments[block_m["w2"]], 1, valid_rows
        )
        for slot in range(lora.max_loras):
            apply_flat_expert_lora(
                down,
                activated,
                lora.lora_a_stacked[1][slot],
                lora.lora_b_stacked[1][slot],
                row_masks[slot],
                perm,
                offsets,
                1,
                gather_from_tokens=False,
                grouped_gemm_fn=grouped_gemm,
            )
        return down

    HummingExperts.__call__ = humming_call_with_lora

    orig_experts_forward = inkling_moe.Inkling2Experts.forward

    def experts_forward_with_lora(
        self: Any,
        x: torch.Tensor,
        routing: Any,
        quantized: Any,
        plan: Any,
        reduce: bool = True,
        push: Any | None = None,
        lora: Any | None = None,
    ) -> Any:
        if lora is None:
            return orig_experts_forward(self, x, routing, quantized, plan, reduce, push)
        if (
            getattr(self, "sm100", False)
            or getattr(self, "sm120", False)
            or getattr(self, "mega", None) is not None
        ):
            raise RuntimeError(
                "H100 HummingExperts LoRA hook only supports Hopper SM90 HummingExperts"
            )
        ids, gammas, src2dst = routing
        assert self.humming is not None, "process_weights_after_loading"
        down = self.humming(
            x,
            ids,
            gammas,
            src2dst,
            self.num_experts * self.ep_size,
            self.gate_cap,
            self.up_cap,
            lora=lora,
        )
        if push is not None:
            inkling_moe.combine_push(down, src2dst, self.topk, push)
            return None
        if not reduce:
            return down, src2dst
        out = inkling_moe.combine(down, src2dst, self.topk, x.dtype)
        return (
            out
            if self.ep_size == 1
            else inkling_moe.tensor_model_parallel_all_reduce(out)
        )

    inkling_moe.Inkling2Experts.forward = experts_forward_with_lora

    orig_moe_forward = inkling_moe.Inkling2MoE.forward

    def moe_forward_with_lora(
        self: Any,
        x: torch.Tensor,
        reduce: bool = True,
        push: Any | None = None,
        lora: Any | None = None,
        pass_idx: int = 0,
    ) -> Any:
        if lora is None:
            return orig_moe_forward(self, x, reduce, push, lora=None, pass_idx=pass_idx)
        experts = self.experts
        if getattr(experts, "humming", None) is None:
            return orig_moe_forward(self, x, reduce, push, lora=lora, pass_idx=pass_idx)
        x = x.contiguous()
        gate = self.gate
        is_padding = None
        if (
            inkling_moe.envs.VLLM_MOE_SKIP_PADDING
            and inkling_moe.is_forward_context_available()
        ):
            is_padding = inkling_moe.get_forward_context().is_padding
        ids, gammas, src2dst = inkling_moe.select_experts(
            x,
            gate.weight,
            gate.bias,
            gate.topk,
            gate.route_scale,
            experts.expert_bounds,
            is_padding,
        )
        capture = self.routing_captures[pass_idx].capture_fn
        if capture is not None:
            capture(self.routed_expert_ids(x))
        return experts(
            x, (ids, gammas, src2dst), None, None, reduce, push, lora=lora
        )

    inkling_moe.Inkling2MoE.forward = moe_forward_with_lora
    _H100_LORA_INSTALLED = True
