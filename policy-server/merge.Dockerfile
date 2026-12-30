# The one-shot weight merge. Pinned exactly: different torch, transformers or
# peft would write different merged bytes and miss the config's
# expectedMergedSha256.
FROM python:3.12-slim

RUN pip install --no-cache-dir \
    "accelerate>=1.10,<2" \
    peft==0.18.1 \
    torch==2.12.1 \
    transformers==5.13.0 \
    huggingface_hub \
    safetensors

ENV PYTHONPATH=/app HF_HOME=/data/huggingface HF_XET_HIGH_PERFORMANCE=1
COPY merge_weights.py inkling2_lora.py config.py merge.py *.json /app/
WORKDIR /app
CMD ["python", "merge.py"]
