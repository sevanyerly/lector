FROM python:3.12-slim

WORKDIR /app

# Official headless Anki engine (Python + compiled Rust backend, no Qt/X11)
RUN pip install --no-cache-dir anki==26.9.5

# Reuse Lector's official GUI-free add-on modules without importing Qt (__init__.py)
RUN mkdir -p /app/lector_addon && touch /app/lector_addon/__init__.py
COPY anki-addon/lector/api.py /app/lector_addon/api.py
COPY anki-addon/lector/notetypes.py /app/lector_addon/notetypes.py
COPY anki-addon/lector/sync.py /app/lector_addon/sync.py
COPY anki-bridge/bridge.py /app/bridge.py

RUN groupadd -g 1000 bridge && useradd -u 1000 -g 1000 -m bridge \
    && mkdir -p /data && chown -R 1000:1000 /app /data

USER 1000:1000
ENV PYTHONUNBUFFERED=1
ENV BRIDGE_DATA_DIR=/data

ENTRYPOINT ["python3", "/app/bridge.py"]
