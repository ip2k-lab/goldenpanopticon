# LAN-only offline producer; never used by the public API/web runtime.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY apps/api/package*.json apps/api/
COPY apps/web/package*.json apps/web/
RUN npm ci --prefix apps/api --ignore-scripts --no-audit --no-fund && npm ci --prefix apps/web --ignore-scripts --no-audit --no-fund
COPY apps/api apps/api
COPY db db
COPY apps/web apps/web
COPY tools/paper tools/paper
RUN npm run build --prefix apps/api
ENTRYPOINT ["python3", "/app/tools/paper/publish.py", "/etc/tf2-paper-producer/config.json"]
ARG SOURCE_REVISION
LABEL org.opencontainers.image.revision=$SOURCE_REVISION
