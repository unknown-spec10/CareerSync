# syntax=docker/dockerfile:1

# =============================================================================
# Stage 1 — build the Vite SPA
# =============================================================================
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS build

WORKDIR /app

# playwright is a devDependency; downloading browsers inside a build
# container is pure waste (it is never used here).
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Dependencies first, from the lockfile only, so this layer is reused
# whenever only application source or VITE_API_URL changes.
COPY package.json package-lock.json ./
RUN npm ci

# Source before build-time API URL so both npm ci and source copy stay cached
# when only VITE_API_URL differs between CI and release builds.
COPY . .

# The API base URL is baked into the bundle at BUILD time (vite.config.mjs
# injects it via `define`), so it has to be an env var during `npm run build`
# and cannot be changed at container start. Pass it with:
#   docker build --build-arg VITE_API_URL=https://api.example.com .
ARG VITE_API_URL=""
ENV VITE_API_URL=$VITE_API_URL

RUN npm run build

# =============================================================================
# Stage 2 — serve the static bundle on Cloud Run
# =============================================================================
FROM nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10 AS runtime

# Same API base as the bundle gets; injected into the CSP connect-src so the
# browser is allowed to call it (http://localhost:8000 locally, https://… in prod).
ARG VITE_API_URL=""

# Only the server block is ours; it replaces the image's stock default server.
COPY nginx.conf /etc/nginx/conf.d/default.conf
RUN sed -i "s|__API_ORIGIN__|${VITE_API_URL}|g" /etc/nginx/conf.d/default.conf

# Cloud Run runs containers as an arbitrary non-root uid and this image drops
# to the built-in `nginx` user (USER below). Non-root nginx cannot write its
# pid to /var/run or its temp dirs under /var/cache/nginx, so relocate the pid,
# hand the cache dir to the runtime user, and drop the `user` directive (it is
# only meaningful for a root master and emits a warning otherwise). Logs in
# the official image are symlinked to stdout/stderr, which works unprivileged.
RUN sed -i \
      -e 's|^user .*|# user: container runs as non-root via USER nginx|' \
      -e 's|^pid .*|pid /tmp/nginx.pid;|' \
      /etc/nginx/nginx.conf \
 && mkdir -p /var/cache/nginx \
 && chown -R nginx:nginx /var/cache/nginx

COPY --from=build /app/dist /usr/share/nginx/html

RUN chown -R nginx:nginx /usr/share/nginx/html \
 && chmod -R a+rX /usr/share/nginx/html

USER nginx

# Cloud Run injects $PORT (default 8080) and requires the container to listen
# on it; nginx.conf listens on 8080 rather than 80.
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1

CMD ["nginx", "-g", "daemon off;"]
