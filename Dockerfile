# syntax=docker/dockerfile:1
# One image for everything. Build from the repository root:
#   docker build -t librarrian .            (production: web bundle built in, served by the API)
#   docker build --target dev ./...         (compose uses this for development)

# A static ffprobe. Only the one binary is carried forward.
FROM docker.io/mwader/static-ffmpeg:7.1 AS ffmpeg

# Shared base: Node, ffprobe and mkvpropedit (the default-audio fix changes track flags without rewriting the file).
FROM docker.io/library/node:22-alpine AS base
COPY --from=ffmpeg /ffprobe /usr/local/bin/ffprobe
RUN apk add --no-cache mkvtoolnix
WORKDIR /app

# Dev: compose bind-mounts ./server over /app and runs `npm install` itself, so no source is baked in.
FROM base AS dev
CMD ["sh", "-c", "npm install --no-audit --no-fund && npm run dev"]

# The web app, compiled to static files.
FROM docker.io/library/node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# Server dependencies from the lockfile, in their own layer so source edits do not reinstall them.
FROM base AS deps
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund

# Production: locked dependencies, server source and the built web app, as an unprivileged user.
FROM base AS prod
ENV NODE_ENV=production DB_PATH=/data/librarrian.db
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json server/tsconfig.json ./
COPY server/src ./src
COPY --from=web /web/dist ./public
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1
CMD ["npx", "tsx", "src/index.ts"]
