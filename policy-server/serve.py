"""Serve the routing policy from the merged weights on every visible GPU.

Each GPU holds one full copy of the model and vLLM spreads requests across
them, so the same bundle serves one H100 or an 8-GPU box.
"""

from importlib.metadata import version
import os
from pathlib import Path


def main() -> None:
    import torch
    import uvicorn

    from config import load_config
    from policy_service import PolicyEngine, create_app

    config = load_config(Path("/app") / os.environ["POLICY_CONFIG"])
    config["resolved"] = {"hf_revision": config["hugging_face"]["revision"]}
    for package in ("vllm", "transformers"):
        if version(package) != config["runtime"][package]:
            raise SystemExit(
                f"image has {package} {version(package)}; "
                f"{os.environ['POLICY_CONFIG']} pins {config['runtime'][package]}"
            )
    api_key = os.environ["POLICY_API_KEY"]
    if len(api_key) < 32:
        raise SystemExit("POLICY_API_KEY must be at least 32 characters")

    gpus = torch.cuda.device_count()
    if gpus == 0:
        raise SystemExit("no GPU visible to the policy server")
    engine = PolicyEngine(config, Path("/data"), data_parallel_size=gpus)
    try:
        uvicorn.run(
            create_app(config, api_key, engine.complete),
            host="0.0.0.0",
            port=8000,
            log_level="warning",
        )
    finally:
        engine.shutdown()


# vLLM starts its engine processes with spawn, which re-imports this file.
if __name__ == "__main__":
    main()
