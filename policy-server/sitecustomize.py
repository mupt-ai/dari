"""Auto-loaded by Python in spawned vLLM worker processes via PYTHONPATH=/app."""

import os

if os.environ.get("DARI_INKLING2_H100_LORA") == "1":
    from inkling2_lora import install_h100_inkling2_moe_lora

    install_h100_inkling2_moe_lora()
