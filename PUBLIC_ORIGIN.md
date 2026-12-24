# Canonical public origin

Configure one explicit HTTPS origin for the site, without a trailing slash, path,
query, fragment, credentials, or default `:443`. For example:
`https://papers.example.invalid:8443`. This example is synthetic, not a service.
There is no production-domain fallback and request headers never select it.

For a standalone synthetic local web build (no archive contacted):

```sh
export PUBLIC_ORIGIN=https://papers.example.invalid
export VITE_PUBLIC_ORIGIN="$PUBLIC_ORIGIN"
npm ci --prefix apps/web --ignore-scripts
npm test --prefix apps/web
npm run build --prefix apps/web
```

The maintained container build takes one value, which is used for both the web
build and API runtime environment:

```sh
docker build --build-arg PUBLIC_ORIGIN=https://papers.example.invalid \
  --build-arg SENTRY_RELEASE="$(git rev-parse HEAD)" \
  -f apps/api/Dockerfile -t archive-synthetic .
```

Use a Git source checkout and the repository root as its build context. The
existing offline symbol-packaging step requires its exact source revision in
`SENTRY_RELEASE`; no telemetry credential or upload is needed for this build. The web builder also copies the
existing API telemetry route/benchmark modules it imports. Offline producer
images use the repository-root `tools/paper/Dockerfile`; supply `PUBLIC_ORIGIN`
when running that producer and the same `publicOrigin` in its JSON config.
These commands do not activate a service or produce public papers.

The deployment plan must supply the same value to:

- `PUBLIC_ORIGIN` for the API and offline paper producer.
- `VITE_PUBLIC_ORIGIN` when building or running the web application.
- `publicOrigin` in the offline producer's JSON configuration.
- `PUBLIC_ORIGIN` when running `tools/paper/layout_digest.py` to select the
  producer/API paper layout digest.

The web build rejects differing paired environment values. Its nonsecret
`telemetry-assets.json` records the origin with the release identity. The producer
rejects a configuration/environment mismatch. The layout digest includes the
origin and the renderer source, so a new origin needs newly generated derived
papers and a matching selected layout digest. Keep the existing source archive;
changing this setting does not require replay extraction or changing opt-outs.
The API validates every cast/profile link against its configured origin.

Set it before enabling a producer or preparing a release. Do not activate
this code against existing papers without the paired configuration and rebuild.

Synthetic checks use `https://papers.example.invalid` and
`https://papers.example.invalid:8443`; none contact those origins. Shared origin
vectors are in `test/public-origin-cases.json`. The paired API test generates an
offline demo PDF and cast page, checks their exact profile URL, then proves that
a validator configured for a different origin refuses the cast page. Existing
current-publication, withdrawal, path, stream and final authorization checks are
unchanged.
