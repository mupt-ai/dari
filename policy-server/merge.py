"""Build the merged policy weights on this machine and check them against the config.

Runs before the server on every `docker compose up`. When the merged model is
already on disk it only re-checks the adapter and the recorded sha.
"""

import hashlib
import json
import os
from pathlib import Path

from huggingface_hub import snapshot_download

from config import load_config
from inkling2_lora import convert_tinker_inkling2_lora
from merge_weights import merge

# An empty token would be sent as a credential; the repos are public.
if not os.environ.get("HF_TOKEN"):
    os.environ.pop("HF_TOKEN", None)

config = load_config(Path("/app") / os.environ["POLICY_CONFIG"])
artifact = config["artifact"]
repo_id = config["hugging_face"]["repo_id"]
revision = config["hugging_face"]["revision"]

adapter_dir = (
    Path(repo_id)
    if Path(repo_id).is_dir()
    else Path(snapshot_download(repo_id, revision=revision))
)
digest = hashlib.sha256()
with (adapter_dir / "adapter_model.safetensors").open("rb") as file:
    for chunk in iter(lambda: file.read(1 << 20), b""):
        digest.update(chunk)
if digest.hexdigest() != artifact["expected_adapter_sha256"]:
    raise SystemExit(
        f"{repo_id}@{revision} adapter sha {digest.hexdigest()} "
        f"does not match the config's {artifact['expected_adapter_sha256']}"
    )

if artifact.get("adapter_mode") == "unmerged_lora":
    base_dir = Path(
        snapshot_download(
            artifact["base_model"],
            revision=artifact["base_revision"],
            ignore_patterns=["mtp.safetensors", ".eval_results/*"],
        )
    )
    out_dir = Path("/data/adapters") / artifact["lora_adapter_name"]
    manifest_path = out_dir / "lora-manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text())
        if manifest.get("base_revision") != artifact["base_revision"]:
            raise SystemExit(
                f"cached LoRA base_revision {manifest.get('base_revision')} "
                f"does not match the config's {artifact['base_revision']}"
            )
        if manifest.get("base_dir") != str(base_dir):
            manifest["base_dir"] = str(base_dir)
            manifest_path.write_text(json.dumps(manifest, indent=2))
    else:
        manifest = convert_tinker_inkling2_lora(
            adapter_dir,
            out_dir,
            base_model=artifact["base_model"],
            base_revision=artifact["base_revision"],
        )
        manifest["base_dir"] = str(base_dir)
        manifest_path.write_text(json.dumps(manifest, indent=2))
    expected_converted = artifact.get("expected_converted_sha256")
    if expected_converted and manifest["converted_sha256"] != expected_converted:
        raise SystemExit(
            f"converted LoRA sha {manifest['converted_sha256']} does not match "
            f"the config's {expected_converted}"
        )
    print(
        f"unmerged LoRA ready: {artifact['lora_adapter_name']} "
        f"{manifest['converted_sha256']}"
    )
else:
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
    print(
        f"merged weights ready: {artifact['merged_model_name']} "
        f"{manifest['merged_sha256']}"
    )
