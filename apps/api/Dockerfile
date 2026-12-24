ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ARG SENTRY_RELEASE
ARG PUBLIC_ORIGIN
ENV SENTRY_RELEASE=$SENTRY_RELEASE PUBLIC_ORIGIN=$PUBLIC_ORIGIN
COPY apps/web/package*.json apps/web/
RUN npm ci --prefix apps/web --ignore-scripts
COPY apps/web apps/web
COPY apps/api/src/telemetry-routes.ts apps/api/src/telemetry-benchmark.ts apps/api/src/
RUN VITE_PUBLIC_ORIGIN="$PUBLIC_ORIGIN" npm run build --prefix apps/web
FROM ${NODE_IMAGE} AS compiled
WORKDIR /app
ARG SENTRY_RELEASE
ARG PUBLIC_ORIGIN
ENV SENTRY_RELEASE=$SENTRY_RELEASE PUBLIC_ORIGIN=$PUBLIC_ORIGIN
COPY apps/api/package*.json apps/api/
RUN npm ci --prefix apps/api --ignore-scripts
COPY apps/api apps/api
RUN npm run build --prefix apps/api
# The media broker ships in the same runtime (tf2-media-broker.service runs dist/main.js).
COPY apps/media-broker/package*.json apps/media-broker/
RUN npm ci --prefix apps/media-broker --ignore-scripts
COPY apps/media-broker/tsconfig.json apps/media-broker/tsconfig.build.json apps/media-broker/
COPY apps/media-broker/src apps/media-broker/src
RUN npm run build --prefix apps/media-broker && npm prune --omit=dev --prefix apps/media-broker
COPY --from=build /app/apps/web/dist /app/apps/web/dist
COPY tools/sentry tools/sentry
# Inject debug IDs into all three tiers and strip their maps before anything is
# staged, so the shipped broker bytes are the injected bytes.
RUN node tools/sentry/package-artifacts.mjs /app/sentry-artifacts
# The broker runs as tf2_media, outside tf2_api, so it reads its subtree as
# "other": stage exactly what ships, make it world-readable and closed, and
# refuse the build otherwise (the deployment's release installer enforces the same).
COPY apps/media-broker/tools/check-runtime-tree.mjs apps/media-broker/tools/check-shipped-telemetry.mjs apps/media-broker/tools/
RUN mkdir -m 0755 /app/media-broker-runtime \
 && cp -a apps/media-broker/package.json apps/media-broker/package-lock.json \
      apps/media-broker/node_modules apps/media-broker/dist /app/media-broker-runtime/ \
 && chmod -R a+rX,go-w,ug-s,a-t /app/media-broker-runtime
# The staged bytes, preloaded: the SDK must load from the pruned subtree, and a
# usage error and an inventory failure (against a loopback store stub) must each
# reach a loopback relay as one event whose frames carry the debug IDs in the
# shipped files. Loopback only, so no network.
RUN --network=none node apps/media-broker/tools/check-shipped-telemetry.mjs --require-debug-ids /app/media-broker-runtime
# Last gate on the subtree: the installer rule, and no source map in dist/.
RUN node apps/media-broker/tools/check-runtime-tree.mjs /app/media-broker-runtime
COPY db db
# Verify compiled imports before producing either export from these exact bytes.
RUN cd apps/api && node test/compiled-runtime.mjs

# One build emits matching runtime JavaScript and private debug artifacts. Never
# serve this export root; only runtime/apps/web/dist is a visitor asset tree.
FROM scratch AS release-bundle
COPY --from=compiled /app/apps/api/package.json /app/apps/api/package-lock.json /runtime/apps/api/
COPY --from=compiled /app/apps/api/node_modules /runtime/apps/api/node_modules
# These are operational source-verification helpers, not visitor/test fixtures.
COPY --from=compiled /app/apps/api/test/screenplay-read-model-source-oracle.mjs /app/apps/api/test/screenplay-oracle-access.mjs /runtime/apps/api/test/
COPY --from=compiled /app/apps/api/dist /runtime/apps/api/dist
COPY --from=compiled /app/media-broker-runtime /runtime/apps/media-broker
COPY --from=compiled /app/apps/web/dist /runtime/apps/web/dist
COPY --from=compiled /app/db /runtime/db
COPY --from=compiled /app/sentry-artifacts /sentry-artifacts

# Keep the ordinary image target last, including its existing operational files.
FROM compiled AS runtime
ENV HOST=0.0.0.0 PORT=3100 WEB_ROOT=/app/apps/web/dist
USER node
EXPOSE 3100
CMD ["node", "--import", "./apps/api/dist/instrument.js", "apps/api/dist/main.js"]
