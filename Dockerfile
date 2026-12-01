# Read-only FLOP voucher tracker: Node 22 HTTP server + built Arc UI.
# Bind 0.0.0.0 and honour PORT. DATA_DIR is ephemeral unless you mount a volume.
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
# Hosted copy: stateless remote MCP at POST /mcp, per-client rate limit, gentle RPC cache.
ENV REMOTE_MCP=1
ENV RATE_LIMIT_PER_MIN=30
ENV HEAD_CACHE_MS=10000

EXPOSE 8787

CMD ["node", "server/index.mjs"]
