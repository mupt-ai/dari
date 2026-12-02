"""Sparse relative attention on the matrix accelerator.

Specialize the attention implementation from the pinned MLX headers: preserve its
fragment layout, reduction and softmax; inject Inkling bias before the reduction.
The zero-valued virtual sink contributes only to the softmax denominator.
"""

from functools import cache

import mlx.core as mx

from .mlx_headers import KERNELS, expand_headers, read_header
from .shaders import load_shader, render


@cache
def kernel():
    base = KERNELS + "steel/attn/"
    text = read_header(base + "kernels/steel_attention_nax.h")
    header = (
        expand_headers(base + "nax.h", KERNELS + "steel/utils.h")
        + "\nusing namespace mlx::steel;\n"
        + text[text.index("struct MaxOp") : text.index("// clang-format off")]
    )
    src = text[
        text.index("  // Prepare MMA tiles") : text.index(
            "\n}", text.index("  // Store results")
        )
    ]
    src = src[: src.index("  if (save_lse")] + src[src.index("  // Store results") :]
    src = src.replace(
        "sinks[tidl.y]",
        "sinks[min(int(tid.x)*BQ+tm+sm+i*otile_t::kFragRowsJump,QL-1)*sinks_strides[1]+tid.y*sinks_strides[2]]",
    )
    for f, val in {
        "Q_strides[2]": "q_strides[1]",
        "K_strides[2]": "k_strides[2]",
        "V_strides[2]": "v_strides[2]",
        "O_strides[2]": "(24*128)",
        "qL_off": "OFF",
        "qL_rem": "(QL%BQ)",
        "kL_rem": "(KL%BK)",
        "NQ_aligned": "(QL/BQ)",
        "NK_aligned": "(KL/BK)",
        "NK": "((KL+BK-1)/BK)",
    }.items():
        src = src.replace("params->" + f, val)
    src = (
        src[: src.index("    // Other masking")]
        + load_shader("nax_relative_bias.metal")
        + "\n"
        + src[src.index("    // Do softmax") :]
    )
    # Skip both key and value addresses together when a local window slides.
    src = src.replace(
        "for (int kb = 0;",
        """int first=LOCAL?max(0,(int(tid.x)*BQ+OFF-1023)/BK):0;
    K+=first*BK*k_strides[2];V+=first*BK*v_strides[2];
    for(int kb=first;""",
    )
    setup = (
        render(
            load_shader("relative_attention_setup.metal"),
            WARP_ROWS="BQ/16",
            WARP_COLS="1",
        )
        + "\nconst float scale2=0.08838834764831845f*M_LOG2E_F;\n"
    )
    assert "params->" not in src
    return mx.fast.metal_kernel(
        name="inkling_nax_rel",
        input_names=["q", "k", "v", "rel", "sinks"],
        output_names=["out"],
        ensure_row_contiguous=False,
        header=header,
        source=setup + src,
    )


def attention(q, k, v, rel, sinks, local, bq=32, bk=64):
    n = q.shape[1]
    t = bq * 2
    return kernel()(
        inputs=[q, k, v, rel, sinks],
        template=[
            ("T", q.dtype),
            ("align_Q", n % bq == 0),
            ("align_K", k.shape[2] % bk == 0),
            ("LOCAL", local),
            ("BQ", bq),
            ("BK", bk),
        ],
        grid=(t * ((n + bq - 1) // bq), 24, 1),
        threadgroup=(t, 1, 1),
        output_shapes=[(1, n, 3072)],
        output_dtypes=[q.dtype],
    )[0]
