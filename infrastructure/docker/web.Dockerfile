# Build from the repository root:
#   docker build -f infrastructure/docker/web.Dockerfile -t undo-web .
# Base images can be pinned by digest with --build-arg NODE_IMAGE=... and NGINX_IMAGE=...
ARG NODE_IMAGE=node:22-slim
ARG NGINX_IMAGE=nginx:1.27-alpine
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/integration-core/package.json packages/integration-core/
COPY packages/sdk-node/package.json packages/sdk-node/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY examples/demo-store/package.json examples/demo-store/
COPY examples/adapter-template/package.json examples/adapter-template/
RUN npm ci --workspace @undo/web
COPY apps/web apps/web
COPY apps/docs apps/docs
RUN npm run build -w @undo/web

FROM ${NGINX_IMAGE}
COPY infrastructure/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
