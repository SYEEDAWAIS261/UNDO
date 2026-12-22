# Operations container: backup, restore and the disaster-recovery drill, run on the stack's own
# network, so MongoDB never needs a published port. It is the official MongoDB image (which ships
# mongodump and mongorestore) with Node.js and UNDO's code added. Started only on demand:
#   docker compose -f infrastructure/docker/docker-compose.prod.yml --env-file .env.production \
#     --profile ops run --rm ops scripts/ops/backup.js --out /backups
# Both base images can be pinned by digest with --build-arg (see docker-compose.prod.yml).
ARG NODE_IMAGE=node:22-slim
ARG MONGO_IMAGE=mongo:7.0

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/integration-core/package.json packages/integration-core/
COPY packages/sdk-node/package.json packages/sdk-node/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY examples/demo-store/package.json examples/demo-store/
COPY examples/adapter-template/package.json examples/adapter-template/
RUN npm ci --omit=dev --workspace @undo/api --workspace @undo/shared --workspace @undo/integration-core --workspace @undo/sdk

FROM ${MONGO_IMAGE}
ARG APP_COMMIT=
ENV NODE_ENV=production UNDO_COMMIT=${APP_COMMIT}
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY packages/shared packages/shared
COPY packages/integration-core packages/integration-core
COPY packages/sdk-node packages/sdk-node
COPY apps/api apps/api
COPY scripts/ops scripts/ops
COPY scripts/smoke-test.js scripts/smoke-test.js
# Fails the build, not a later backup, if Node.js or the tools cannot run on this base.
RUN node --version && mongodump --version && mongorestore --version && node -e "require('mongoose'); require('@undo/sdk')"
# The image's own entrypoint starts MongoDB; this container only runs the tools.
ENTRYPOINT ["node"]
CMD ["-e", "console.log('Run scripts/ops/backup.js, restore.js or drill.js')"]
