"""The routing policy service, independent of where it runs.

vLLM serves the merged policy weights behind the subset of the OpenAI chat
API the routing backend calls. ``serve.py`` runs it on any machine with
NVIDIA GPUs; Dari's own deployment also hosts it on Modal.

``config`` everywhere is the policy config (see ``config.py``) as a snake_case
dict, plus ``resolved.hf_revision``.
"""

import asyncio
import hashlib
import json
import os
from pathlib import Path
import time
from typing import Any, Awaitable, Callable
import uuid

from image_input import decode_images, image_token_budget, prompt_messages
from openai_contract import offered_actions

# Long enough for a full 4096-token thinking segment under load (~40 tok/s).
# Past this the caller gets a clean 503 and its fallback selector takes over.
# A caller that stops waiting sooner ends its decision when it disconnects.
POLICY_WAIT_SECONDS = 120
CHAT_COMPLETION_FIELDS = {
    "logprobs",
    "max_completion_tokens",
    "max_tokens",
    "messages",
    "model",
    "n",
    "response_format",
    "stream",
    "temperature",
    "top_logprobs",
    "top_p",
}


def validate_request(
    service: dict[str, Any], body: dict[str, Any]
) -> tuple[list[str], list[int]]:
    unsupported = sorted(set(body) - CHAT_COMPLETION_FIELDS)
    if unsupported:
        raise ValueError(f"unsupported request fields: {unsupported}")
    stream = body.get("stream", False)
    if not isinstance(stream, bool):
        raise ValueError("stream must be a boolean")
    if stream:
        raise ValueError("streaming is not supported")
    if body.get("model") != service["served_model"]:
        raise LookupError("model not found")
    temperature = body.get("temperature", 0)
    if isinstance(temperature, bool) or not isinstance(temperature, (int, float)):
        raise ValueError("temperature must be numeric")
    if temperature != 0:
        raise ValueError("only temperature=0 is supported")
    top_p = body.get("top_p", 1)
    if isinstance(top_p, bool) or not isinstance(top_p, (int, float)):
        raise ValueError("top_p must be numeric")
    if top_p != 1:
        raise ValueError("only top_p=1 is supported")
    n = body.get("n", 1)
    if isinstance(n, bool) or not isinstance(n, int) or n != 1:
        raise ValueError("only n=1 is supported")
    output_limit_fields = [
        field
        for field in ("max_tokens", "max_completion_tokens")
        if body.get(field) is not None
    ]
    if len(output_limit_fields) > 1:
        raise ValueError("use only one of max_tokens and max_completion_tokens")
    for field in output_limit_fields:
        value = body[field]
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise ValueError(f"{field} must be a positive integer")
    logprobs = body.get("logprobs", False)
    if not isinstance(logprobs, bool):
        raise ValueError("logprobs must be a boolean")
    top_logprobs = body.get("top_logprobs", 0)
    if (
        isinstance(top_logprobs, bool)
        or not isinstance(top_logprobs, int)
        or not 0 <= top_logprobs <= 20
    ):
        raise ValueError("top_logprobs must be an integer from 0 to 20")
    if top_logprobs > 0 and not logprobs:
        raise ValueError("top_logprobs requires logprobs=true")
    # Message shape (and image count) is validated here; the template
    # messages and image payloads are rebuilt by the caller.
    prompt_messages(body.get("messages"), service.get("image_input"))
    return offered_actions(body, max_actions=service["max_actions"])


def action_completions(
    tokenizer: Any,
    actions: list[str],
    lease_turns: list[int] | None = None,
) -> tuple[list[str], list[list[int]]]:
    # Lease requests constrain over the full action x turns cross-product so
    # the sampled completion always carries a commitment from the offered menu.
    completions = (
        [json.dumps({"action": action}, separators=(",", ":")) for action in actions]
        if not lease_turns
        else [
            json.dumps({"action": action, "turns": turns}, separators=(",", ":"))
            for action in actions
            for turns in lease_turns
        ]
    )
    token_ids = [
        [
            int(token)
            for token in tokenizer.encode(
                completion,
                add_special_tokens=False,
            )
        ]
        for completion in completions
    ]
    if any(not tokens for tokens in token_ids) or len(
        {tuple(tokens) for tokens in token_ids}
    ) != len(token_ids):
        raise ValueError("action completions do not tokenize distinctly")
    return completions, token_ids


def validate_output_limit(
    service: dict[str, Any], body: dict[str, Any], choices: list[list[int]]
) -> None:
    field = next(
        (
            field
            for field in ("max_tokens", "max_completion_tokens")
            if body.get(field) is not None
        ),
        None,
    )
    if field is None:
        return
    required_tokens = (
        max(len(choice) for choice in choices) + 1 + service["max_thinking_tokens"]
    )
    if body[field] < required_tokens:
        raise ValueError(f"{field} must be at least {required_tokens}")


def _special_token_id(tokenizer: Any, token: str) -> int | None:
    token_id = tokenizer.convert_tokens_to_ids(token)
    if token_id is None or token_id == getattr(tokenizer, "unk_token_id", None):
        return None
    return int(token_id)


def is_inkling_tokenizer(tokenizer: Any) -> bool:
    return (
        _special_token_id(tokenizer, "<|content_thinking|>") is not None
        and _special_token_id(tokenizer, "<|end_message|>") is not None
    )


def _inkling_header(tokenizer: Any, thinking: bool) -> list[int]:
    role = _special_token_id(tokenizer, "<|message_model|>")
    kind = _special_token_id(
        tokenizer, "<|content_thinking|>" if thinking else "<|content_text|>"
    )
    if role is None or kind is None:
        raise RuntimeError("Inkling tokenizer missing model header special tokens")
    return [role, kind]


def thinking_end_token_id(tokenizer: Any) -> int:
    if is_inkling_tokenizer(tokenizer):
        token_id = _special_token_id(tokenizer, "<|end_message|>")
        if token_id is None:
            raise RuntimeError("Inkling tokenizer missing <|end_message|> token")
        return token_id
    token_id = _special_token_id(tokenizer, "</think>")
    if token_id is None:
        raise RuntimeError("tokenizer has no </think> token for the thinking budget")
    return token_id


def forced_thinking_suffix_ids(tokenizer: Any) -> list[int]:
    end_id = thinking_end_token_id(tokenizer)
    if is_inkling_tokenizer(tokenizer):
        return [end_id] + _inkling_header(tokenizer, thinking=False)
    return [end_id]


def validated_prompt_token_ids(
    service: dict[str, Any],
    tokenizer: Any,
    messages: list[dict[str, Any]],
) -> list[int]:
    thinking = service["max_thinking_tokens"] > 0
    if is_inkling_tokenizer(tokenizer):
        template_kwargs: dict[str, Any] = {
            "tokenize": True,
            "add_generation_prompt": True,
            "reasoning_effort": (
                service.get("reasoning_strength") if thinking else "none"
            ),
        }
        if template_kwargs["reasoning_effort"] is None:
            template_kwargs.pop("reasoning_effort")
        encoded = tokenizer.apply_chat_template(messages, **template_kwargs)
    else:
        template_kwargs = {
            "tokenize": True,
            "add_generation_prompt": True,
            "enable_thinking": thinking,
        }
        if service.get("reasoning_strength"):
            template_kwargs["reasoning_effort"] = service["reasoning_strength"]
        encoded = tokenizer.apply_chat_template(messages, **template_kwargs)
    if hasattr(encoded, "keys") and "input_ids" in encoded:
        encoded = encoded["input_ids"]
    if hasattr(encoded, "tolist"):
        encoded = encoded.tolist()
    if encoded and isinstance(encoded[0], list):
        encoded = encoded[0]
    prompt_ids = [int(token) for token in encoded]
    if is_inkling_tokenizer(tokenizer):
        prompt_ids = prompt_ids + _inkling_header(tokenizer, thinking=thinking)
    if not prompt_ids or len(prompt_ids) > service["max_prompt_tokens"]:
        raise ValueError(
            f"prompt has {len(prompt_ids)} tokens; "
            f"limit is {service['max_prompt_tokens']}"
        )
    return prompt_ids


def validate_prompt(service: dict[str, Any], tokenizer: Any, body: dict[str, Any]) -> None:
    """Every check a request must pass before it reaches the GPU."""
    actions, lease_turns = validate_request(service, body)
    _, choices = action_completions(tokenizer, actions, lease_turns)
    validate_output_limit(service, body, choices)
    template_messages, _ = prompt_messages(body["messages"], service.get("image_input"))
    validated_prompt_token_ids(service, tokenizer, template_messages)


class PolicyEngine:
    """OpenAI-contract policy decisions served by vLLM over merged weights.

    The adapter is merged into the base ahead of time (merge_weights.py):
    the hybrid-attention and MoE modules this policy adapts are outside what
    LoRA runtimes cover, and merged weights make the engine choice a pure
    serving decision. Thinking is greedy under the same budget-and-closer
    protocol; the action decodes via guided choice over the exact
    action x lease completion set.

    ``model_root`` holds ``merged/<merged_model_name>`` and the compile caches.
    ``data_parallel_size`` runs one full model copy per GPU; vLLM spreads
    requests across them.
    """

    def __init__(
        self,
        config: dict[str, Any],
        model_root: Path,
        data_parallel_size: int = 1,
    ) -> None:
        import torch

        self.artifact = config["artifact"]
        self.service = config["service"]
        self.hf_revision = config["resolved"]["hf_revision"]
        image_input = self.service.get("image_input")

        # Compiled graphs and autotuned kernels are architecture-specific:
        # an H100-built fp8 graph fails to load on A100 ("fp8e4nv not
        # supported in this architecture"), and vLLM then pays a failed
        # autotune before recompiling from scratch. Key the caches on the
        # capability of the GPU this process actually landed on.
        major, minor = torch.cuda.get_device_capability()
        cache_root = model_root / "runtime-cache" / f"sm{major}{minor}"
        os.environ["VLLM_CACHE_ROOT"] = str(cache_root / "vllm")
        os.environ["TRITON_CACHE_DIR"] = str(cache_root / "triton")
        os.environ["TORCHINDUCTOR_CACHE_DIR"] = str(cache_root / "torchinductor")

        from transformers import AutoTokenizer
        from vllm import AsyncEngineArgs

        adapter_mode = self.artifact.get("adapter_mode", "merged")
        self.lora_request = None
        if adapter_mode == "unmerged_lora":
            from vllm.lora.request import LoRARequest
            from inkling2_lora import install_h100_inkling2_moe_lora

            adapter_dir = model_root / "adapters" / self.artifact["lora_adapter_name"]
            manifest = json.loads((adapter_dir / "lora-manifest.json").read_text())
            expected_converted = self.artifact.get("expected_converted_sha256")
            if expected_converted and manifest.get("converted_sha256") != expected_converted:
                raise RuntimeError(
                    "converted LoRA SHA-256 mismatch: "
                    f"expected {expected_converted}, got {manifest.get('converted_sha256')}"
                )
            if manifest.get("base_revision") != self.artifact["base_revision"]:
                raise RuntimeError("LoRA adapter base revision does not match config")
            model_dir = Path(manifest["base_dir"])
            self.tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
            self.merged_sha256 = manifest["converted_sha256"]
            os.environ["DARI_INKLING2_H100_LORA"] = "1"
            install_h100_inkling2_moe_lora()
            self.lora_request = LoRARequest("policy", 1, str(adapter_dir))
            extra_lora_kwargs: dict[str, Any] = {
                "enable_lora": True,
                "max_loras": 1,
                "max_lora_rank": int(manifest["max_lora_rank"]),
                "lora_dtype": manifest.get("dtype", "bfloat16"),
                "enable_lora_embedding_modules": (
                    "lm_head" in manifest.get("target_modules", [])
                ),
            }
        else:
            model_dir = model_root / "merged" / self.artifact["merged_model_name"]
            manifest = json.loads((model_dir / "merge-manifest.json").read_text())
            if manifest.get("merged_sha256") != self.artifact["expected_merged_sha256"]:
                raise RuntimeError(
                    "merged model SHA-256 mismatch: "
                    f"expected {self.artifact['expected_merged_sha256']}, "
                    f"got {manifest.get('merged_sha256')}"
                )
            if manifest.get("base_revision") != self.artifact["base_revision"]:
                raise RuntimeError("merged model base revision does not match config")
            if bool(manifest.get("multimodal")) != (image_input is not None):
                raise RuntimeError(
                    "merged model multimodality does not match service.imageInput"
                )
            self.tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
            self.merged_sha256 = manifest["merged_sha256"]
            extra_lora_kwargs = {}
        # Images expand into vision tokens after the prompt-token check, so
        # the window grows by the worst case per image.
        image_tokens = (
            image_input["max_images"] * image_token_budget(image_input["max_image_edge"])
            if image_input
            else 0
        )
        # The async engine continuously batches concurrent decisions, trading
        # strict batch-of-1 reproducibility (near-tie greedy picks can depend
        # on co-batched traffic) for a several-fold throughput gain per GPU.
        # Consecutive lease decisions for one conversation share almost the
        # whole prompt, so prefix caching turns their prefill into an
        # incremental cost instead of re-processing the full context.
        quant_file = model_dir / "hf_quant_config.json"
        self.uses_inkling2_quant = (
            quant_file.exists()
            and json.loads(quant_file.read_text()).get("quant_method") == "inkling2"
        )
        engine_kwargs: dict[str, Any] = {
            "model": str(model_dir),
            "max_model_len": self.service["max_prompt_tokens"]
            + self.service["max_thinking_tokens"]
            + image_tokens
            + 64,
            "gpu_memory_utilization": 0.92,
            # Inkling2's hybrid SConv + looped pass caches show prefix-cache
            # logit drift on vLLM 0.36.0; keep prefix caching off for Inkling2
            # until upstream SConv prefix caching is verified exact.
            "enable_prefix_caching": not self.uses_inkling2_quant,
            # Decisions are long prefills with short decodes; the default
            # 1024-seq batch only inflates CUDA graph capture at boot.
            "max_num_seqs": 64,
            "data_parallel_size": data_parallel_size,
            **extra_lora_kwargs,
        }
        if not self.uses_inkling2_quant:
            engine_kwargs["quantization"] = "fp8"
        if image_input:
            engine_kwargs["limit_mm_per_prompt"] = {"image": image_input["max_images"]}
        elif self.uses_inkling2_quant:
            engine_kwargs["limit_mm_per_prompt"] = {"image": 0}
        self.engine = self.async_engine_class().from_engine_args(
            AsyncEngineArgs(**engine_kwargs)
        )

    def shutdown(self) -> None:
        # Without an explicit engine shutdown, SIGINT drains wedge on vLLM's
        # multiprocessing atexit join.
        shutdown = getattr(getattr(self, "engine", None), "shutdown", None)
        if shutdown is not None:
            shutdown()

    @staticmethod
    def async_engine_class():
        """The continuously-batching engine across vLLM API generations."""
        try:
            from vllm.v1.engine.async_llm import AsyncLLM

            return AsyncLLM
        except ImportError:
            from vllm import AsyncLLMEngine

            return AsyncLLMEngine

    async def final_output(self, prompt_ids: list[int], params, images: list[Any]):
        from vllm import TokensPrompt

        # The chat template left one <|image_pad|> per picture in the token
        # prompt; vLLM's multimodal processor expands each into that image's
        # vision tokens, so the images ride along in placeholder order.
        prompt = (
            TokensPrompt(prompt_token_ids=prompt_ids, multi_modal_data={"image": images})
            if images
            else TokensPrompt(prompt_token_ids=prompt_ids)
        )
        final = None
        gen_kwargs: dict[str, Any] = {"request_id": uuid.uuid4().hex}
        if self.lora_request is not None:
            gen_kwargs["lora_request"] = self.lora_request
        async for out in self.engine.generate(
            prompt,
            params,
            **gen_kwargs,
        ):
            final = out
        if final is None:
            raise RuntimeError("vLLM generate produced no output")
        return final

    async def think(self, prompt_ids: list[int], images: list[Any]) -> list[int]:
        from vllm import SamplingParams

        budget = self.service["max_thinking_tokens"]
        if budget == 0:
            return []
        end_token_id = thinking_end_token_id(self.tokenizer)
        # Matching training, the closer is the only terminator: raw EOS is an
        # ordinary token during thinking, or forced closers would diverge.
        output = (
            await self.final_output(
                prompt_ids,
                SamplingParams(
                    temperature=0,
                    max_tokens=budget - 1,
                    stop_token_ids=[end_token_id],
                    ignore_eos=True,
                ),
                images,
            )
        ).outputs[0]
        produced = list(output.token_ids)
        if produced and produced[-1] == end_token_id:
            produced.pop()
        return produced + forced_thinking_suffix_ids(self.tokenizer)

    @staticmethod
    def constrained_choice_kwargs(completions: list[str]) -> dict[str, Any]:
        """Constrain decoding to the completion set across vLLM API generations.

        vLLM renamed guided decoding to structured outputs; the old spelling is
        removed in current releases while older pins only have the old one.
        """
        try:
            from vllm.sampling_params import StructuredOutputsParams
        except ImportError:
            from vllm.sampling_params import GuidedDecodingParams

            return {"guided_decoding": GuidedDecodingParams(choice=completions)}
        return {"structured_outputs": StructuredOutputsParams(choice=completions)}

    async def complete(self, body: dict[str, Any]) -> dict[str, Any]:
        from vllm import SamplingParams

        service = self.service
        image_input = service.get("image_input")
        actions, lease_turns = validate_request(service, body)
        completions, choices = action_completions(self.tokenizer, actions, lease_turns)
        validate_output_limit(service, body, choices)
        template_messages, image_payloads = prompt_messages(body["messages"], image_input)
        prompt_ids = validated_prompt_token_ids(service, self.tokenizer, template_messages)
        images = (
            decode_images(image_payloads, image_input["max_image_edge"])
            if image_payloads
            else []
        )
        started = time.perf_counter()
        thinking_ids = await self.think(prompt_ids, images)
        # Grammar-constrained decoding may emit non-canonical token splits
        # (digits one at a time), so the canonical choice length is not an
        # upper bound; the grammar itself terminates generation, the budget
        # only needs to never truncate mid-choice.
        action_request = await self.final_output(
            prompt_ids + thinking_ids,
            SamplingParams(
                temperature=0,
                max_tokens=2 * max(len(choice) for choice in choices) + 16,
                logprobs=max(1, int(body.get("top_logprobs", 0) or 0)),
                **self.constrained_choice_kwargs(completions),
            ),
            images,
        )
        action_output = action_request.outputs[0]
        # With images the engine's prompt is longer than the text tokens
        # counted above; report what was actually prefilled.
        prompt_tokens = len(action_request.prompt_token_ids or prompt_ids) - len(
            thinking_ids
        )
        latency_ms = (time.perf_counter() - started) * 1000
        # A trailing EOS is transport framing, not part of the guided choice:
        # strip it before matching and before building content logprobs.
        visible_ids = list(action_output.token_ids)
        eos_token_id = self.tokenizer.eos_token_id
        if (
            eos_token_id is not None
            and visible_ids
            and visible_ids[-1] == eos_token_id
        ):
            visible_ids.pop()
        choice_text = self.tokenizer.decode(visible_ids, skip_special_tokens=False)
        try:
            choice_index = completions.index(choice_text)
        except ValueError:
            raise RuntimeError(
                f"guided decode escaped constrained choices: {choice_text!r}"
            ) from None
        generated_with_eos = list(visible_ids)
        if eos_token_id is not None and (
            not generated_with_eos or generated_with_eos[-1] != eos_token_id
        ):
            generated_with_eos.append(int(eos_token_id))

        top_logprobs = int(body.get("top_logprobs", 0) or 0)
        logprob_entries = []
        for index, token_id in enumerate(visible_ids):
            position = (action_output.logprobs or [])
            entry = position[index] if index < len(position) else {}
            chosen = entry.get(token_id)
            ranked = sorted(
                entry.items(), key=lambda pair: pair[1].logprob, reverse=True
            )
            top = [
                {
                    "token": self.tokenizer.decode([other_id], skip_special_tokens=False),
                    "bytes": list(
                        self.tokenizer.decode(
                            [other_id], skip_special_tokens=False
                        ).encode("utf-8")
                    ),
                    "logprob": float(other.logprob),
                }
                for other_id, other in ranked[:top_logprobs]
            ]
            token = self.tokenizer.decode([token_id], skip_special_tokens=False)
            logprob_entries.append(
                {
                    "token": token,
                    "bytes": list(token.encode("utf-8")),
                    "logprob": float(chosen.logprob) if chosen is not None else 0.0,
                    "top_logprobs": top,
                }
            )

        runtime_tag = runtime_name(self.artifact)
        return {
            "id": f"chatcmpl-modal-{uuid.uuid4().hex}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": service["served_model"],
            "system_fingerprint": (
                f"{runtime_tag}:{self.artifact['base_revision'][:12]}:{self.merged_sha256[:12]}"
            ),
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": completions[choice_index],
                        # The decoded thinking trace, in the field providers
                        # already use for it; callers that only read content
                        # are unaffected, and ops can see why the policy chose.
                        "reasoning_content": self.tokenizer.decode(
                            thinking_ids, skip_special_tokens=True
                        ),
                        "refusal": None,
                    },
                    "logprobs": (
                        {"content": logprob_entries}
                        if body.get("logprobs", False)
                        else None
                    ),
                    "finish_reason": "stop",
                }
            ],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": len(thinking_ids) + len(generated_with_eos),
                "total_tokens": prompt_tokens
                + len(thinking_ids)
                + len(generated_with_eos),
            },
            # The routing backend reads serving metadata from this field.
            "x_modal": {
                "runtime": runtime_tag,
                "model_revision": self.artifact["base_revision"],
                "adapter_sha256": self.artifact["expected_adapter_sha256"],
                "hf_adapter_revision": self.hf_revision,
                "prompt_token_ids_sha256": hashlib.sha256(
                    json.dumps(prompt_ids, separators=(",", ":")).encode()
                ).hexdigest(),
                "completion_token_ids": generated_with_eos,
                "thinking_tokens": len(thinking_ids),
                "images": len(images),
                "inference_latency_ms": latency_ms,
            },
        }


def runtime_name(artifact: dict[str, Any]) -> str:
    if artifact.get("adapter_mode") == "unmerged_lora":
        return "vllm-inkling2-unmerged-lora"
    if "inkling" in str(artifact.get("base_model", "")).lower():
        return "vllm-inkling2-mxfp8-merged"
    return "vllm-fp8-merged"


async def caller_left(request) -> None:
    """Return once the caller closes the connection. The body is already read,
    so the only message still to come is the disconnect."""
    while (await request.receive())["type"] != "http.disconnect":
        pass


def create_app(
    config: dict[str, Any],
    api_key: str,
    complete: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    validate: Callable[[dict[str, Any]], None] | None = None,
):
    """The authenticated HTTP surface; ``complete`` answers one validated body.

    ``validate`` is an optional up-front check that raises ValueError/LookupError
    for a bad request. It runs before the ``POLICY_WAIT_SECONDS`` deadline
    starts, so only the wait for the answer counts against it.

    A decision whose caller disconnects is cancelled, which makes vLLM abort
    it. A caller gives up on a slow decision and asks again, so answering the
    one it left would spend the GPU on decisions nobody reads while the ones
    still wanted wait behind them.

    FastAPI reads the handlers' ``Request`` annotations at runtime, so this
    module must not use ``from __future__ import annotations``.
    """
    import secrets

    from fastapi import FastAPI, HTTPException, Request, Response

    artifact = config["artifact"]
    service = config["service"]
    image_input = service.get("image_input")
    web_app = FastAPI(title="Dari Routing Policy")

    def authorize(request: Request) -> None:
        scheme, separator, provided = request.headers.get(
            "authorization", ""
        ).partition(" ")
        if (
            scheme != "Bearer"
            or not separator
            or not secrets.compare_digest(provided.encode(), api_key.encode())
        ):
            raise HTTPException(status_code=401, detail="Unauthorized")

    @web_app.get("/health")
    async def health(request: Request):
        authorize(request)
        return {
            "status": "gateway_ready",
            "model": service["served_model"],
            "runtime": runtime_name(artifact),
            "model_revision": artifact["base_revision"],
            "adapter_sha256": artifact["expected_adapter_sha256"],
            "hf_adapter_revision": config["resolved"]["hf_revision"],
        }

    @web_app.get("/v1/models")
    async def models(request: Request):
        authorize(request)
        return {
            "object": "list",
            "data": [
                {
                    "id": service["served_model"],
                    "object": "model",
                    "created": 0,
                    "owned_by": "private",
                    # The routing backend follows the deployed policy's
                    # protocol: true switches it to lease negotiation with
                    # its own constant menu.
                    "lease_protocol": bool(service.get("lease_protocol", False)),
                    # True switches the routing backend to cache-grouped
                    # action labels ("A:high"), which this adapter was trained on.
                    "cache_grouped_actions": bool(
                        service.get("cache_grouped_actions", False)
                    ),
                    # The trained lease menu; absent leaves the backend's own.
                    **(
                        {"lease_turns": list(service["lease_turns"])}
                        if service.get("lease_turns")
                        else {}
                    ),
                    # False keeps routers on placeholders; a limit lets the
                    # routing backend attach that many request images.
                    "image_input": (
                        {"max_images": image_input["max_images"]} if image_input else False
                    ),
                }
            ],
        }

    @web_app.post("/v1/chat/completions")
    async def chat_completions(request: Request):
        authorize(request)
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(
                status_code=400,
                detail="request body must be JSON",
            ) from None
        if not isinstance(body, dict):
            raise HTTPException(
                status_code=400, detail="request body must be an object"
            )
        try:
            if validate is not None:
                validate(body)
            answer = asyncio.ensure_future(complete(body))
            left = asyncio.ensure_future(caller_left(request))
            try:
                await asyncio.wait(
                    {answer, left},
                    timeout=POLICY_WAIT_SECONDS,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if answer.done():
                    return answer.result()
                if left.done():
                    return Response(status_code=499)
                raise asyncio.TimeoutError
            finally:
                answer.cancel()
                left.cancel()
        except LookupError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except asyncio.TimeoutError:
            raise HTTPException(
                status_code=503,
                detail=(
                    "policy worker did not answer within "
                    f"{POLICY_WAIT_SECONDS}s (cold boot or saturation)"
                ),
            ) from None
        except Exception as error:
            raise HTTPException(
                status_code=500,
                detail=f"{type(error).__name__}: {error}",
            ) from error

    return web_app
