# Lidlr — single-file on-prem deployment
# Build: docker build -t lidlr .
# Run:   docker run -d -p 3000:3000 -v lidlr-data:/app/data lidlr
FROM node:22-alpine

WORKDIR /app
# some Lidl sites (e.g. .pl) send oversized response headers — the app's own
# outbound calls handle that per-request (maxHeaderSize in src/lib/manuals.ts),
# so the process-wide inbound allowance stays modest: 256 kB instead of the
# 1 MB previously set here, which allowed header-based memory exhaustion on
# the public HTTP server.
ENV NODE_ENV=production \
    DATABASE_URL=file:/app/data/lidlr.db \
    NODE_OPTIONS=--max-http-header-size=262144

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build && npm cache clean --force

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && addgroup -S lidlr && adduser -S lidlr -G lidlr && mkdir -p /app/data && chown -R lidlr:lidlr /app
USER lidlr

EXPOSE 3000
ENTRYPOINT ["docker-entrypoint.sh"]
