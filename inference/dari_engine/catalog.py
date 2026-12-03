"""Discover shipped model manifests without importing any engine or GPU library."""

import json
import os
from dataclasses import dataclass
from importlib import import_module
from importlib.resources import files
from types import ModuleType


@dataclass(frozen=True)
class Model:
    adapter: str
    repository: str
    revision: str
    download_gb: float
    input: list  # What the model reads: "text", and "image" when it sees images.
    # Ascending by memory_gb: the last row a Mac's memory reaches is its
    # setting. The Dari CLI reads the same rows to show and pass them.
    settings: list

    @property
    def backend(self) -> ModuleType:
        return import_module(self.adapter)

    def setting(self, memory_bytes):
        """Context window and weights for this much memory; None below the first row."""
        fits = [s for s in self.settings if memory_bytes >= s["memory_gb"] * 1024**3]
        return fits[-1] if fits else None


def memory_bytes():
    return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")


def _catalog():
    models = {}
    for package in files("dari_engine.engines").iterdir():
        manifest = package.joinpath("models.json")
        if not manifest.is_file():
            continue
        for name, spec in json.loads(manifest.read_text(encoding="utf-8")).items():
            if name in models:
                raise ValueError(f"Duplicate local model: {name}")
            models[name] = Model(**spec)
    return models


DEFAULT_MODEL = "inkling-2-mini"
MODELS = _catalog()
