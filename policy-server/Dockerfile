# The policy server. requirements.txt pins every package, so a rebuild gets the
# image that was tested. The base image, vllm and transformers match the
# config's `runtime` block; serve.py refuses to start if the config pins a
# different vllm or transformers.
FROM nvidia/cuda:13.0.2-cudnn-devel-ubuntu22.04

ARG POLICY_CONFIG=dari-router-1.2.json

COPY --from=ghcr.io/astral-sh/uv:0.11.3 /uv /usr/local/bin/uv
COPY requirements*.txt /tmp/reqs/
COPY *.json /tmp/configs/
RUN set -eu; \
    PY_VER=$(sed -n 's/.*"python"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "/tmp/configs/${POLICY_CONFIG}"); \
    VLLM_VER=$(sed -n 's/.*"vllm"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "/tmp/configs/${POLICY_CONFIG}"); \
    test -n "$PY_VER" && test -n "$VLLM_VER"; \
    REQ_FILE="/tmp/reqs/requirements-${VLLM_VER}.txt"; \
    if [ ! -f "$REQ_FILE" ]; then REQ_FILE="/tmp/reqs/requirements.txt"; fi; \
    uv venv --python "$PY_VER" /venv; \
    uv pip install --python /venv --no-deps -r "$REQ_FILE"; \
    uv pip check --python /venv; \
    rm -rf /tmp/reqs /tmp/configs

ENV PATH=/venv/bin:$PATH \
    PYTHONPATH=/app \
    HF_HOME=/data/huggingface \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    TOKENIZERS_PARALLELISM=false \
    VLLM_DISABLE_COMPILE_CACHE=0
COPY policy_service.py openai_contract.py image_input.py config.py serve.py inkling2_lora.py sitecustomize.py *.json /app/
WORKDIR /app
CMD ["python", "serve.py"]
