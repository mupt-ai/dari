# The policy server. requirements.txt pins every package, so a rebuild gets the
# image that was tested. The base image, vllm and transformers match the
# config's `runtime` block; serve.py refuses to start if the config pins a
# different vllm or transformers.
FROM nvidia/cuda:13.0.2-cudnn-devel-ubuntu22.04

COPY --from=ghcr.io/astral-sh/uv:0.11.3 /uv /usr/local/bin/uv
COPY requirements.txt /tmp/requirements.txt
RUN uv venv --python 3.10 /venv \
 && uv pip install --python /venv --no-deps -r /tmp/requirements.txt \
 && uv pip check --python /venv

ENV PATH=/venv/bin:$PATH \
    PYTHONPATH=/app \
    HF_HOME=/data/huggingface \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    TOKENIZERS_PARALLELISM=false \
    VLLM_DISABLE_COMPILE_CACHE=0
COPY policy_service.py openai_contract.py image_input.py config.py serve.py *.json /app/
WORKDIR /app
CMD ["python", "serve.py"]
