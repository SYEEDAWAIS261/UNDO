# Build from the repository root:
#   docker build -f infrastructure/docker/web.Dockerfile -t undo-web .
FROM node:22-slim AS build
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

FROM nginx:1.27-alpine
COPY infrastructure/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
