"""Merge a frozen LoRA adapter into its base model.

vLLM serving wants plain merged weights: the adapter targets hybrid-attention
and MoE modules that LoRA runtimes do not cover. The merge runs on CPU and
writes ``<out_dir>/merge-manifest.json`` with the sha256 over the merged
shards, which configs pin as ``artifact.expectedMergedSha256``.

merge.py runs this on the serving machine, and Dari's own Modal deployment runs
it too. Both must use the same torch/transformers/peft pins, or the merged
bytes (and so the pinned sha) differ.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any


def merge(
    adapter_repo: str,
    adapter_revision: str,
    base: str,
    base_revision: str,
    out_dir: Path,
    multimodal: bool = False,
) -> dict[str, str]:
    import hashlib
    import json
    import shutil

    import torch
    from huggingface_hub import hf_hub_download, snapshot_download
    from huggingface_hub.errors import EntryNotFoundError
    from transformers import AutoModelForCausalLM, AutoTokenizer

    manifest_path = out_dir / "merge-manifest.json"
    requested = {
        "adapter_repo": adapter_repo,
        "adapter_revision": adapter_revision,
        "base": base,
        "base_revision": base_revision,
        "multimodal": multimodal,
    }
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text())
        recorded = {key: manifest.get(key) for key in requested}
        if recorded != requested:
            raise RuntimeError(
                f"merged artifact {out_dir} was built from {recorded}, "
                f"not the requested {requested}; pick a new output directory"
            )
        return manifest
    # A directory without a manifest is a crashed earlier attempt; stale
    # shards would contaminate the digest of the fresh merge.
    if out_dir.exists():
        shutil.rmtree(out_dir)

    adapter_dir = Path(snapshot_download(adapter_repo, revision=adapter_revision))
    tokenizer = AutoTokenizer.from_pretrained(base, revision=base_revision)
    if multimodal:
        from transformers import AutoModelForImageTextToText

        model = AutoModelForImageTextToText.from_pretrained(
            base,
            revision=base_revision,
            dtype=torch.bfloat16,
            low_cpu_mem_usage=True,
        )
    else:
        model = AutoModelForCausalLM.from_pretrained(
            base,
            revision=base_revision,
            dtype=torch.bfloat16,
            low_cpu_mem_usage=True,
        )
    model = apply_adapter(model, adapter_dir)

    out_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(out_dir, safe_serialization=True)
    tokenizer.save_pretrained(out_dir)

    # When the base repo wraps the text model in a composite (omni/VL) config,
    # the causal-LM extraction saves a text-only config that vLLM's
    # ForCausalLM implementation refuses to parse. Keep the composite config,
    # pointed at the text-only architecture. A multimodal merge keeps the
    # composite model itself, so its saved config is already right. Either
    # way, carry the processor files the multimodal renderer resolves at
    # engine start; they are copied rather than loaded because instantiating
    # the processor here would pull in torchvision for its video branch.
    from transformers import AutoConfig

    repo_config = AutoConfig.from_pretrained(base, revision=base_revision)
    if repo_config.__class__ is not model.config.__class__:
        if multimodal:
            raise RuntimeError("multimodal merge did not load the composite model")
        repo_config.architectures = [type(model).__name__]
        repo_config.save_pretrained(out_dir)
    if repo_config.__class__ is not model.config.__class__ or multimodal:
        for name in (
            "preprocessor_config.json",
            "processor_config.json",
            "video_preprocessor_config.json",
        ):
            try:
                cached = hf_hub_download(base, name, revision=base_revision)
            except EntryNotFoundError:
                continue
            shutil.copy(cached, out_dir / name)

    shards = sorted(out_dir.glob("*.safetensors"))
    digest = hashlib.sha256()
    for shard in shards:
        digest.update(shard.read_bytes())
    manifest = {
        "merged_dir": str(out_dir),
        "merged_sha256": digest.hexdigest(),
        "adapter_repo": adapter_repo,
        "adapter_revision": adapter_revision,
        "base": base,
        "base_revision": base_revision,
        "multimodal": multimodal,
        "shards": str(len(shards)),
    }
    manifest_path.write_text(json.dumps(manifest, indent=1))
    return manifest


# The text tower's modules are `model.layers.*` in the causal-LM view the
# adapter was trained on and `model.language_model.layers.*` inside the
# composite model. PEFT injects LoRA by module-name suffix, so the layers land
# in the right place either way, but its weight loading matches full names and
# would silently leave every LoRA tensor at zero. Load the tensors by hand and
# insist on an exact one-to-one match so a no-op merge cannot ship.
def apply_adapter(model: Any, adapter_dir: Path) -> Any:
    from peft import LoraConfig, get_peft_model, get_peft_model_state_dict, set_peft_model_state_dict
    from safetensors.torch import load_file

    peft_model = get_peft_model(model, LoraConfig.from_pretrained(str(adapter_dir)))
    # An adapter on lm_head would otherwise expect the base lm_head weight
    # among its tensors; only the LoRA factors belong to the adapter.
    expected = set(get_peft_model_state_dict(peft_model, save_embedding_layers=False).keys())
    adapter_weights = load_file(str(adapter_dir / "adapter_model.safetensors"))
    remapped = {remap_adapter_key(key, expected): value for key, value in adapter_weights.items()}
    missing = expected - set(remapped)
    unexpected = set(remapped) - expected
    if missing or unexpected or len(remapped) != len(adapter_weights):
        raise RuntimeError(
            "adapter tensors do not match the model's LoRA modules: "
            f"{len(missing)} missing, {len(unexpected)} unexpected, "
            f"{len(adapter_weights) - len(remapped)} collided"
        )
    set_peft_model_state_dict(peft_model, remapped)
    return peft_model.merge_and_unload()


TEXT_TOWER_PREFIX = "base_model.model.model.layers."
COMPOSITE_TEXT_TOWER_PREFIX = "base_model.model.model.language_model.layers."


def remap_adapter_key(key: str, expected: set[str]) -> str:
    if key in expected:
        return key
    if key.startswith(TEXT_TOWER_PREFIX):
        composite = COMPOSITE_TEXT_TOWER_PREFIX + key[len(TEXT_TOWER_PREFIX):]
        if composite in expected:
            return composite
    return key
