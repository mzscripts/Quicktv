FROM node:22-bookworm-slim AS dependencies
WORKDIR /build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && find node_modules/node-pty -name spawn-helper -exec chmod 0755 {} +

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 runner \
    && useradd --system --uid 10001 --gid runner --home-dir /nonexistent --shell /usr/sbin/nologin runner
COPY --from=dependencies --chown=runner:runner /build/node_modules ./node_modules
COPY --chown=runner:runner package.json ./
COPY --chown=runner:runner src ./src
USER runner
EXPOSE 3000
CMD ["node", "src/server.js"]
