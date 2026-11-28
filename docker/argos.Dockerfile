# Self-hosted Argos Translate sidecar for Lidlr.
# Built automatically by `docker compose up -d --build`. Models auto-download
# on first start into the lt-models volume (~2 GB for the default language
# set) and persist across restarts and updates. The volume is the same one
# LibreTranslate previously used (identical on-disk layout), so already-
# downloaded models are reused, not re-downloaded.
FROM python:3.12-slim

WORKDIR /app
ENV PIP_NO_CACHE_DIR=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    "argostranslate==1.9.6" \
    "fastapi==0.115.*" \
    "uvicorn[standard]==0.32.*" \
    "langdetect==1.0.9"

COPY docker/argos-server.py /app/argos-server.py

# Models live in $HOME/.local/share/argos-translate — point HOME at the volume.
# Single uvicorn worker: torch/numpy (pulled in via argostranslate/stanza)
# cannot be loaded more than once per process, so uvicorn's multi-worker
# spawn crashes at import. CPU parallelism comes from CTranslate2's internal
# threads instead, which use all cores inside this one process.
ENV HOME=/data \
    ARGOS_LANGS="en,de,fr,nl,it,es,pt,pl,cs,sk,hu,ro,bg,fi,sv,da"
VOLUME ["/data"]
EXPOSE 5000

CMD ["uvicorn", "argos-server:app", "--host", "0.0.0.0", "--port", "5000"]
