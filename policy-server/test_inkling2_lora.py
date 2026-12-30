import json
from pathlib import Path
import tempfile
import unittest

try:
    import numpy  # noqa: F401
    import torch
    from safetensors import safe_open
    from safetensors.torch import save_file

    _HAS_TORCH = True
except ImportError:
    _HAS_TORCH = False

from inkling2_lora import (
    apply_flat_expert_lora,
    convert_tinker_inkling2_lora,
    sort_flat_expert_rows,
)


def _reference_grouped_gemm(
    x: "torch.Tensor",
    weight: "torch.Tensor",
    perm: "torch.Tensor",
    offsets: "torch.Tensor",
    num_rows: int,
    topk: int,
    gather: bool,
    out: "torch.Tensor | None" = None,
) -> "torch.Tensor":
    """Exact CPU reference matching vllm/models/inkling2/nvidia/ops/grouped_gemm.py."""
    num_experts, n, _ = weight.shape
    result = out if out is not None else x.new_zeros((num_rows, n))
    for expert in range(num_experts):
        start = int(offsets[expert].item())
        end = int(offsets[expert + 1].item())
        if start == end:
            continue
        if gather:
            src = x[(perm[start:end].long() // topk)]
        else:
            src = x[start:end]
        prod = (src.float() @ weight[expert].float().T).to(result.dtype)
        if out is not None:
            result[start:end] += prod
        else:
            result[start:end] = prod
    return result


@unittest.skipUnless(_HAS_TORCH, "requires torch, numpy, and safetensors")
class Inkling2LoRATest(unittest.TestCase):
    def test_tinker_to_vllm_conversion_is_mathematically_exact(self) -> None:
        torch.manual_seed(7)
        num_experts, hidden, inter, rank, vocab = 4, 32, 16, 4, 24
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "tinker"
            dst = root / "vllm"
            src.mkdir()

            a_attn = torch.randn(rank, hidden)
            b_attn = torch.randn(hidden, rank)
            a_w1 = torch.randn(1, rank, hidden)
            b_w1 = torch.randn(num_experts, inter, rank)
            a_w3 = torch.randn(1, rank, hidden)
            b_w3 = torch.randn(num_experts, inter, rank)
            a_w2 = torch.randn(num_experts, rank, inter)
            b_w2 = torch.randn(1, hidden, rank)
            a_lm = torch.randn(rank, hidden)
            b_lm = torch.randn(vocab, rank)

            save_file(
                {
                    "language_model.layers.0.attn.wq_du.lora_A.weight": a_attn,
                    "language_model.layers.0.attn.wq_du.lora_B.weight": b_attn,
                    "language_model.layers.0.mlp.experts.w1.lora_A.weight": a_w1,
                    "language_model.layers.0.mlp.experts.w1.lora_B.weight": b_w1,
                    "language_model.layers.0.mlp.experts.w3.lora_A.weight": a_w3,
                    "language_model.layers.0.mlp.experts.w3.lora_B.weight": b_w3,
                    "language_model.layers.0.mlp.experts.w2.lora_A.weight": a_w2,
                    "language_model.layers.0.mlp.experts.w2.lora_B.weight": b_w2,
                    "language_model.lm_head.lora_A.weight": a_lm,
                    "language_model.lm_head.lora_B.weight": b_lm,
                },
                str(src / "adapter_model.safetensors"),
            )
            (src / "adapter_config.json").write_text(
                json.dumps({"r": rank, "lora_alpha": rank})
            )

            manifest = convert_tinker_inkling2_lora(src, dst, dtype="float32")
            self.assertEqual(manifest["source_tensors"], 10)
            self.assertEqual(manifest["converted_tensors"], 8)
            self.assertEqual(manifest["max_lora_rank"], 2 * rank)

            cfg = json.loads((dst / "adapter_config.json").read_text())
            self.assertEqual(cfg["rank_pattern"], {"w13_weight": 2 * rank})
            self.assertEqual(cfg["alpha_pattern"], {"w13_weight": 2 * rank})
            self.assertEqual(
                cfg["target_modules"], ["lm_head", "w13_weight", "w2_weight", "wq_du"]
            )

            with safe_open(str(dst / "adapter_model.safetensors"), framework="pt") as f:
                w13_a = f.get_tensor(
                    "base_model.model.model.llm.layers.0.mlp.experts.w13_weight.lora_A.weight"
                )
                w13_b = f.get_tensor(
                    "base_model.model.model.llm.layers.0.mlp.experts.w13_weight.lora_B.weight"
                )
                w2_a = f.get_tensor(
                    "base_model.model.model.llm.layers.0.mlp.experts.w2_weight.lora_A.weight"
                )
                w2_b = f.get_tensor(
                    "base_model.model.model.llm.layers.0.mlp.experts.w2_weight.lora_B.weight"
                )
                lm_a = f.get_tensor("base_model.model.lm_head.lora_A.weight")
                lm_b = f.get_tensor("base_model.model.lm_head.lora_B.weight")

            x = torch.randn(num_experts, hidden)
            for e in range(num_experts):
                expected_w1 = b_w1[e] @ (a_w1[0] @ x[e])
                expected_w3 = b_w3[e] @ (a_w3[0] @ x[e])
                actual_w13 = w13_b[e] @ (w13_a[e] @ x[e])
                self.assertTrue(torch.allclose(actual_w13[0::2], expected_w1, atol=1e-5))
                self.assertTrue(torch.allclose(actual_w13[1::2], expected_w3, atol=1e-5))

                h = torch.randn(inter)
                expected_w2 = b_w2[0] @ (a_w2[e] @ h)
                actual_w2 = w2_b[e] @ (w2_a[e] @ h)
                self.assertTrue(torch.allclose(actual_w2, expected_w2, atol=1e-5))

            self.assertTrue(torch.equal(lm_a, a_lm))
            self.assertTrue(torch.equal(lm_b, b_lm))

    def test_flat_expert_lora_matches_naive_per_slot_reference(self) -> None:
        torch.manual_seed(11)
        tokens, topk, num_experts, hidden, inter, rank = 5, 3, 6, 16, 12, 4
        x = torch.randn(tokens, hidden)
        ids = torch.randint(0, num_experts, (tokens, topk), dtype=torch.int32)
        token_has_lora = torch.tensor([1.0, 0.0, 1.0, 1.0, 0.0])

        a_w13 = torch.randn(num_experts, rank, hidden)
        b_w13 = torch.randn(num_experts, 2 * inter, rank)
        a_w2 = torch.randn(num_experts, rank, inter)
        b_w2 = torch.randn(num_experts, hidden, rank)

        base_gate_up = torch.randn(tokens * topk, 2 * inter)
        actual_gate_up = base_gate_up.clone()
        perm, offsets = sort_flat_expert_rows(ids.reshape(-1), num_experts)
        row_mask_sorted = token_has_lora[(perm.long() // topk)]

        apply_flat_expert_lora(
            actual_gate_up,
            x,
            a_w13,
            b_w13,
            row_mask_sorted,
            perm,
            offsets,
            topk,
            gather_from_tokens=True,
            grouped_gemm_fn=_reference_grouped_gemm,
        )

        expected_gate_up = base_gate_up.clone()
        for t in range(tokens):
            for k in range(topk):
                r = t * topk + k
                e = int(ids[t, k].item())
                if token_has_lora[t].item() > 0:
                    expected_gate_up[r] += b_w13[e] @ (a_w13[e] @ x[t])
        self.assertTrue(torch.allclose(actual_gate_up, expected_gate_up, atol=1e-5))

        activated = torch.randn(tokens * topk, inter)
        base_down = torch.randn(tokens * topk, hidden)
        actual_down = base_down.clone()
        apply_flat_expert_lora(
            actual_down,
            activated,
            a_w2,
            b_w2,
            row_mask_sorted,
            perm,
            offsets,
            1,
            gather_from_tokens=False,
            grouped_gemm_fn=_reference_grouped_gemm,
        )
        expected_down = base_down.clone()
        for t in range(tokens):
            for k in range(topk):
                r = t * topk + k
                e = int(ids[t, k].item())
                if token_has_lora[t].item() > 0:
                    expected_down[r] += b_w2[e] @ (a_w2[e] @ activated[r])
        self.assertTrue(torch.allclose(actual_down, expected_down, atol=1e-5))

        # Verify -1 padding rows are untouched.
        padded_ids = ids.clone()
        padded_ids[0, :] = -1
        pad_perm, pad_offsets = sort_flat_expert_rows(padded_ids.reshape(-1), num_experts)
        pad_mask_sorted = token_has_lora[(pad_perm.long() // topk)]
        pad_out_large = base_gate_up.clone()
        apply_flat_expert_lora(
            pad_out_large,
            x,
            a_w13,
            b_w13,
            pad_mask_sorted,
            pad_perm,
            pad_offsets,
            topk,
            gather_from_tokens=True,
            grouped_gemm_fn=_reference_grouped_gemm,
        )
        self.assertTrue(torch.equal(pad_out_large[:topk], base_gate_up[:topk]))
        self.assertTrue(
            torch.allclose(pad_out_large[topk:], expected_gate_up[topk:], atol=1e-5)
        )


if __name__ == "__main__":
    unittest.main()
