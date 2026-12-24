# Build context is the repository root.
FROM rust:1.91-bookworm@sha256:c1e5f19e773b7878c3f7a805dd00a495e747acbdc76fb2337a4ebf0418896b33 AS build
RUN apt-get update && apt-get install -y --no-install-recommends libopus-dev=1.3.1-3 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
ENV CARGO_BUILD_JOBS=2
COPY extractor/Cargo.toml extractor/Cargo.lock ./
COPY extractor/condition-policy.json ./condition-policy.json
COPY extractor/src ./src
RUN cargo test --locked --bin tf2-gameplay && cargo build --release --locked --bin tf2-gameplay && strip target/release/tf2-gameplay
# Sentry SDK and OpenTelemetry exporter for tools/telemetry/tf2_sentry.py: the hash-locked
# list, pure-Python wheels only, so the site works with any Python 3.11+ in the final image.
FROM python:3.11-slim-trixie@sha256:cce12316475d7d56d605f76e1d811d0dc4e7227f2d4afd29951521264f504ff8 AS telemetry
COPY tools/telemetry/requirements.txt /tmp/tf2-telemetry-requirements.txt
RUN python3 -m pip install --no-cache-dir --disable-pip-version-check --no-deps --require-hashes \
      --only-binary=:all: --implementation py --abi none --platform any --python-version 3.11 \
      --target /opt/tf2-telemetry/site -r /tmp/tf2-telemetry-requirements.txt && \
    chmod -R a+rX /opt/tf2-telemetry
COPY --chmod=0644 tools/telemetry/tf2_sentry.py /opt/tf2-telemetry/tf2_sentry.py
FROM python:3.11-slim-trixie@sha256:cce12316475d7d56d605f76e1d811d0dc4e7227f2d4afd29951521264f504ff8
COPY --from=build /build/target/release/tf2-gameplay /usr/local/bin/tf2-gameplay
COPY --from=build /usr/lib/x86_64-linux-gnu/libopus.so.0.8.0 /usr/local/lib/libopus.so.0
COPY --from=build /usr/share/doc/libopus0/copyright /usr/share/doc/libopus0/copyright
RUN ldconfig
WORKDIR /app
COPY --chmod=0644 apps/gameplay/dispatch.py apps/gameplay/player_events.py apps/gameplay/condition_rises.py ./
COPY --from=telemetry /opt/tf2-telemetry /opt/tf2-telemetry
ENV PYTHONPATH=/opt/tf2-telemetry${PYTHONPATH:+:${PYTHONPATH}}
USER 1000:1000
ENTRYPOINT ["python3", "/app/dispatch.py"]
CMD ["/archive", "--extractor", "/usr/local/bin/tf2-gameplay"]
