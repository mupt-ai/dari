"""Local model management. Only an explicit install or pull can download weights."""

import argparse
import os
import sys
from pathlib import Path

from huggingface_hub.errors import LocalEntryNotFoundError

from dari_engine.catalog import DEFAULT_MODEL, MODELS, memory_bytes


def main():
    parser = argparse.ArgumentParser(
        prog="dari-inference", description="Serve a Dari-optimized model offline."
    )
    parser.add_argument(
        "action",
        nargs="?",
        default="serve",
        choices=[*MODELS, "install", "serve", "run", "pull", "list", "show"],
    )
    parser.add_argument("model", nargs="?", choices=MODELS)
    parser.add_argument(
        "--snapshot", type=Path, help="Serve an existing local checkpoint"
    )
    parser.add_argument("--port", type=int, default=8081)
    parser.add_argument(
        "--context-window",
        type=int,
        default=os.getenv("DARI_CONTEXT_LENGTH"),
        help="Combined input and output budget (default: chosen for this Mac's memory)",
    )
    parser.add_argument(
        "--weights",
        choices=["official", "4bit"],
        default=os.getenv("DARI_INFERENCE_WEIGHTS"),
        help="official serves the checkpoint as published; 4bit also stores "
        "attention, the vocabulary head and the embedding in 4 bits at load "
        "(less memory, faster decode, slightly different outputs; default: "
        "chosen for this Mac's memory)",
    )
    args = parser.parse_args()
    if args.action in ("run", "pull", "show") and not args.model:
        parser.error(f"{args.action} requires a model name")
    if args.model and args.action not in ("run", "install", "pull", "show"):
        parser.error(f"Unexpected model argument for {args.action}")
    if args.snapshot and args.action in ("install", "pull", "list", "show"):
        parser.error("--snapshot is for serving existing weights")
    if args.action == "list":
        # Every supported model, and whether its weights are here. The Dari
        # CLI prints the same table before the runtime is installed.
        width = max(map(len, ["NAME", *MODELS]))
        print(f"{'NAME':{width}}  STATUS")
        for name, model in sorted(MODELS.items()):
            try:
                model.backend.resolve_snapshot(model, install=False)
                status = "installed"
            except (LocalEntryNotFoundError, FileNotFoundError):
                status = "not installed"
            print(f"{name:{width}}  {status}")
        return
    name = args.model or (args.action if args.action in MODELS else DEFAULT_MODEL)
    model = MODELS[name]
    install = args.action in ("install", "pull")
    try:
        snapshot = args.snapshot or model.backend.resolve_snapshot(
            model, install=install
        )
    except (LocalEntryNotFoundError, FileNotFoundError) as exc:
        if install:
            parser.exit(1, f"Installation incomplete: {exc}\n")
        parser.exit(
            1, f"Model not installed: {name}. Run: dari-inference pull {name}\n"
        )
    if install:
        print(f"Ready: {name} at {snapshot}")
    elif args.action == "show":
        setting = model.setting(memory_bytes())
        print(
            f"Model: {name}\nEngine: {model.backend.ENGINE}\nWeights: {model.repository}@{model.revision}\nModel context limit: {model.backend.max_context(snapshot):,} tokens"
        )
        if setting:
            print(
                f"On this Mac: {setting['context_window']:,} tokens, {setting['weights']} weights"
            )
            if "warning" in setting:
                print(setting["warning"])
    else:
        from dari_engine.server import serve

        window, weights = args.context_window, args.weights
        memory = memory_bytes()
        setting = model.setting(memory)
        if setting is None and (window is None or weights is None):
            parser.exit(
                1,
                f"{name} needs a Mac with at least {model.settings[0]['memory_gb']} GB "
                f"of memory; this one has {memory / 1024**3:.0f} GB.\n",
            )
        # Said at every start, whether this Mac's setting or a saved one is used.
        if setting and "warning" in setting:
            print(setting["warning"], file=sys.stderr)
        if setting:
            window = setting["context_window"] if window is None else window
            weights = setting["weights"] if weights is None else weights
        serve(name, model, snapshot, args.port, window, weights)


if __name__ == "__main__":
    main()
