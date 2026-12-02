"""Independent single-sequence text inference; see INDEPENDENT.md for supported workloads."""

import os

# MLX hands the GPU a command buffer every 40 to 50 operations or megabytes
# of operands, and lets the host run ten buffers ahead of it. A decode round's
# draft is a few hundred small operations: cut that fine, the host is still
# submitting the draft when it should be building the verification that
# follows it, and the GPU then waits for the host. Larger buffers than these
# slow the prompt instead. MLX reads the limits when it is first imported,
# which is why they are set here, before any module of the engine imports it.
os.environ.setdefault("MLX_MAX_OPS_PER_BUFFER", "150")
os.environ.setdefault("MLX_MAX_MB_PER_BUFFER", "200")
