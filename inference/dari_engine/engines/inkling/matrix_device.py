"""Enable matrix kernels only on GPU architectures identified by MLX."""

import re
from functools import cache

import mlx.core as mx


@cache
def matrix_accelerator():
    arch = mx.device_info().get("architecture", "")
    match = re.fullmatch(r"applegpu_g(\d+)[a-z]*", arch or "")
    return match is not None and int(match[1]) >= 17
