# The policy server. Base image and pins match the config's `runtime` block;
# serve.py refuses to start if the config pins a different vllm or transformers.
FROM nvidia/cuda:13.0.2-cudnn-devel-ubuntu22.04

COPY --from=ghcr.io/astral-sh/uv:0.11.3 /uv /usr/local/bin/uv
RUN uv venv --python 3.10 /venv \
 && uv pip install --python /venv vllm==0.26.0 transformers==5.13.0 "fastapi[standard]>=0.116,<1"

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
