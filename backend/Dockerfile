# Backend image. Build context is this directory:
#   docker build -t careersync-backend backend/
#
# Everything in app/ is the application package; the seeded SQLite file in
# data/demo.db is baked in read-only and copied to a writable path at boot
# (see docker-entrypoint.py), because Cloud Run mounts the image read-only.

# ─── Stage 1: Builder ─────────────────────────────────────────
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34 AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1

# gcc is needed only to compile pinned wheels (bcrypt, etc.); dropped after build.
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Isolated venv keeps the runtime layer clean and owned by the app user.
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

COPY requirements.lock /tmp/requirements.lock
RUN pip install --no-cache-dir -r /tmp/requirements.lock

# Pre-bake the MiniLM ONNX graph + tokenizer into the HF cache so cold starts
# skip the HuggingFace download. Runs the same loader the app uses.
ENV HF_HOME=/opt/hf-cache
COPY app/core/minilm_onnx.py /tmp/minilm_onnx.py
RUN python /tmp/minilm_onnx.py

# Litestream streams the SQLite WAL to object storage so the demo's writes
# survive Cloud Run's ephemeral /tmp. Fetched here because the runtime stage
# stays slim and ships no curl.
ARG LITESTREAM_VERSION=0.3.13
ARG LITESTREAM_SHA256=eb75a3de5cab03875cdae9f5f539e6aedadd66607003d9b1e7a9077948818ba0
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-amd64.tar.gz" \
        -o /tmp/litestream.tar.gz \
    && echo "${LITESTREAM_SHA256}  /tmp/litestream.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream \
    && chmod +x /usr/local/bin/litestream \
    && rm -f /tmp/litestream.tar.gz \
    && rm -rf /var/lib/apt/lists/*

# ─── Stage 2: Runtime ─────────────────────────────────────────
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34

# poppler-utils — pdf2image needs pdftoppm (PDF→image for offline OCR)
# tesseract-ocr — pytesseract OCR fallback for scanned resumes
# libmagic1    — native file-type sniffing by parsing libs
RUN apt-get update && apt-get install -y --no-install-recommends \
    poppler-utils \
    tesseract-ocr \
    libmagic1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 appuser \
    && mkdir -p /app/data/raw_files /opt/hf-cache /tmp/raw_files \
    && chown -R appuser:appuser /app /opt/hf-cache /tmp/raw_files

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/hf-cache /opt/hf-cache
COPY --from=builder /usr/local/bin/litestream /usr/local/bin/litestream

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/opt/hf-cache \
    PORT=8080 \
    DB_BACKEND=sqlite \
    DEMO_DB_PATH=/app/demo.db \
    SQLITE_PATH=/tmp/careersync.db \
    FILE_STORAGE_PATH=/tmp/raw_files

WORKDIR /app

COPY --chown=appuser:appuser app/ ./app/
COPY --chown=appuser:appuser docker-entrypoint.py ./
# Alembic config + revision chain. The entrypoint runs the bootstrap before
# uvicorn; app/main.py only verifies the stamped head.
COPY --chown=appuser:appuser alembic.ini ./
COPY --chown=appuser:appuser alembic/ ./alembic/
# Litestream retention/interval policy (bounded replica growth).
COPY --chown=appuser:appuser litestream.yml /etc/litestream.yml
# Read-only seed; the entrypoint copies it to $SQLITE_PATH on first boot. The seed is
# gitignored (it holds a slice of production rows), so a fresh clone has no demo.db — a
# literal `COPY data/demo.db` would then fail the build. Copy the directory instead, move the
# seed if it exists, and discard the staging copy so nothing else from data/ ships.
COPY --chown=appuser:appuser data/ /tmp/seed/
RUN if [ -f /tmp/seed/demo.db ]; then \
        cp /tmp/seed/demo.db /app/demo.db && echo "baked demo seed"; \
    else \
        echo "no baked demo seed — the service will start with an empty database"; \
    fi \
    && rm -rf /tmp/seed

USER appuser

EXPOSE 8080

# /health never touches the DB — safe for fast cold-start probing.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD python -c "import urllib.request, os; port=os.getenv('PORT','8080'); urllib.request.urlopen(f'http://localhost:{port}/health', timeout=5)"

# Entrypoint: restores the SQLite replica (or baked seed), optionally loads
# GCP Secret Manager values, migrates the schema to the Alembic head, then execs
# the command under Litestream. The 5 s uvicorn graceful window leaves the rest
# of Cloud Run's 10 s SIGTERM budget for Litestream's final WAL flush.
ENTRYPOINT ["python", "docker-entrypoint.py"]
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --timeout-graceful-shutdown 5 --no-access-log"]
