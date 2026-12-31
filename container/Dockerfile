FROM python:3.12-slim-trixie
COPY --from=node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=ghcr.io/astral-sh/uv:0.14 /uv /usr/local/bin/uv
# The Vibe version baked into the image. The Worker can start a newer one it has tested; see README.
ARG VIBE_VERSION=3.2.10
RUN uv venv -q --python /usr/local/bin/python3.12 /opt/vibe/$VIBE_VERSION \
 && uv pip install -q --no-cache --python /opt/vibe/$VIBE_VERSION/bin/python mistral-vibe==$VIBE_VERSION \
 && echo $VIBE_VERSION > /opt/vibe/baked
COPY . /app/
ENTRYPOINT ["/app/start.sh"]
