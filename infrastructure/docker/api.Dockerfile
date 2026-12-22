# Build from the repository root:
#   docker build -f infrastructure/docker/api.Dockerfile -t undo-api .
# The base image can be pinned by digest with --build-arg NODE_IMAGE=node:22-slim@sha256:...
ARG NODE_IMAGE=node:22-slim
FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app

# Manifests first, so dependencies are reinstalled only when they change.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/integration-core/package.json packages/integration-core/
COPY packages/sdk-node/package.json packages/sdk-node/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY examples/demo-store/package.json examples/demo-store/
COPY examples/adapter-template/package.json examples/adapter-template/
RUN npm ci --omit=dev --workspace @undo/api --workspace @undo/shared

COPY packages/shared packages/shared
COPY apps/api apps/api

USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/api/src/server.js"]
