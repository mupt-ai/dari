"""Build the merged policy weights on this machine and check them against the config.

Runs before the server on every `docker compose up`. When the merged model is
already on disk it only re-checks the adapter and the recorded sha.
"""

import hashlib
import os
from pathlib import Path

from huggingface_hub import snapshot_download

from config import load_config
from merge_weights import merge

# An empty token would be sent as a credential; the repos are public.
if not os.environ.get("HF_TOKEN"):
    os.environ.pop("HF_TOKEN", None)

config = load_config(Path("/app") / os.environ["POLICY_CONFIG"])
artifact = config["artifact"]
repo_id = config["hugging_face"]["repo_id"]
revision = config["hugging_face"]["revision"]

adapter_dir = Path(snapshot_download(repo_id, revision=revision))
digest = hashlib.sha256()
with (adapter_dir / "adapter_model.safetensors").open("rb") as file:
    for chunk in iter(lambda: file.read(1 << 20), b""):
        digest.update(chunk)
if digest.hexdigest() != artifact["expected_adapter_sha256"]:
    raise SystemExit(
        f"{repo_id}@{revision} adapter sha {digest.hexdigest()} "
        f"does not match the config's {artifact['expected_adapter_sha256']}"
    )

manifest = merge(
    repo_id,
    revision,
    artifact["base_model"],
    artifact["base_revision"],
    Path("/data/merged") / artifact["merged_model_name"],
    multimodal=config["service"].get("image_input") is not None,
)
if manifest["merged_sha256"] != artifact["expected_merged_sha256"]:
    raise SystemExit(
        f"merged sha {manifest['merged_sha256']} does not match the config's "
        f"{artifact['expected_merged_sha256']}"
    )
print(f"merged weights ready: {artifact['merged_model_name']} {manifest['merged_sha256']}")
