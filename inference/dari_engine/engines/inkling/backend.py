"""Official Inkling shards and optimized runtime. List/show never load Metal."""

import json
import os
import threading
import time
from pathlib import Path

from huggingface_hub import snapshot_download
from huggingface_hub.utils import tqdm

FAMILY = "inkling"
ENGINE = "Dari Metal"
WEIGHT_FORMAT = "safetensors"


def max_context(snapshot):
    return json.loads((snapshot / "config.json").read_text())["text_config"][
        "model_max_length"
    ]


def load(snapshot, context_window, weights="official"):
    import mlx.core as mx

    from .runtime import Runtime

    mx.set_cache_limit(512 * 1024**2)
    return Runtime(snapshot, context_window, weights)


class PullProgress(tqdm):
    """Writes the bytes downloaded so far to the file named by
    DARI_PULL_PROGRESS, so the Dari CLI can draw its own progress.

    The downloader reports bytes on several bars (network, disk, one per
    file); the most advanced one is the progress, which is exact while one
    large shard dominates the download, as it does here."""

    seen = {}
    written = 0.0
    # Files download on several threads, one bar each.
    lock = threading.Lock()

    def update(self, n=1):
        super().update(n)
        path = os.environ.get("DARI_PULL_PROGRESS")
        if not path or getattr(self, "unit", None) == "it":
            return
        with PullProgress.lock:
            PullProgress.seen[id(self)] = PullProgress.seen.get(id(self), 0) + (n or 0)
            now = time.monotonic()
            if now - PullProgress.written < 0.25:
                return
            PullProgress.written = now
            try:
                tmp = f"{path}.tmp"
                Path(tmp).write_text(str(max(PullProgress.seen.values())))
                os.replace(tmp, path)
            except OSError:
                pass  # Progress is cosmetic; it never fails a download.


def resolve_snapshot(model, install):
    def fetch(patterns):
        return Path(
            snapshot_download(
                model.repository,
                revision=model.revision,
                allow_patterns=patterns,
                local_files_only=not install,
                tqdm_class=PullProgress,
            )
        )

    # The engine needs the text and vision shards and the draft head.
    metadata = [
        "config.json",
        "generation_config.json",
        "model.safetensors.index.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "chat_template.jinja",
    ]
    root = fetch(metadata)
    for name in metadata:
        if not (root / name).is_file():
            raise FileNotFoundError(name)
    weights = json.loads((root / "model.safetensors.index.json").read_text())[
        "weight_map"
    ]
    if "model.llm.embed.weight" not in weights:
        raise ValueError("Expected the official Inkling text checkpoint")
    shards = sorted(
        {v for k, v in weights.items() if k.startswith(("model.llm.", "model.visual."))}
    )
    # The official draft head enables speculative decoding.
    files = [*shards, "mtp.safetensors"]
    if install:
        fetch(files)
    for name in files:
        if not (root / name).is_file():
            raise FileNotFoundError(name)
    return root
