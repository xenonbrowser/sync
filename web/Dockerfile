# syntax=docker/dockerfile:1
# Built from the repository root (the pnpm workspace):
#   docker build -f web/Dockerfile .
# Base images are pinned by digest so builds are reproducible and a moved tag
# cannot change what we ship. The tag is kept for readability (Docker ignores
# it when a digest is present); its major matches .node-version. Refresh with:
#   docker buildx imagetools inspect <tag>
FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS builder

# Node 25 and later ship without Corepack; it installs the pnpm that the root
# package.json's packageManager names.
RUN npm install --global corepack@0.36.0 && corepack enable pnpm

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/package.json
COPY extension/package.json extension/package.json
COPY hosted/package.json hosted/package.json
RUN pnpm install --frozen-lockfile --filter ./web...

COPY third-party-licenses.ts LICENSE NOTICE.md ./
COPY web web

# Baked into the static JS bundle at build time (see docker-compose.yml).
ARG VITE_API_BASE_URL
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}

RUN pnpm --dir web run build

FROM nginx:1.31-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8 AS runtime

COPY --from=builder /build/web/dist /usr/share/nginx/html
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY web/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY web/api-proxy.conf /etc/nginx/snippets/api-proxy.conf
COPY web/docker-entrypoint.d/10-real-ip.sh /docker-entrypoint.d/10-real-ip.sh
RUN chmod +x /docker-entrypoint.d/10-real-ip.sh

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:80/ >/dev/null || exit 1
