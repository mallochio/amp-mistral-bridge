FROM node:24-bookworm-slim
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
ENV UV_TOOL_DIR=/opt/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_PYTHON_INSTALL_DIR=/opt/uv-python
RUN uv tool install --python 3.12 mistral-vibe==3.2.7
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
ENV HOME=/home/node VIBE_HOME=/home/node/.vibe PORT=8080
COPY --chown=node:node vibe-config.toml /home/node/.vibe/config.toml
RUN chown -R node:node /home/node/.vibe
USER node
EXPOSE 8080
CMD ["node","/app/src/server.mjs"]
