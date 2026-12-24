# Build context: source repository containing this reviewed worker.
# Extend an exact approved gameplay image; preserve its signed extractor bytes.
ARG GAMEPLAY_IMAGE
FROM ${GAMEPLAY_IMAGE}
USER root
ARG GAMEPLAY_BINARY_SHA256
RUN test -n "$GAMEPLAY_BINARY_SHA256" && \
    printf '%s  /usr/local/bin/tf2-gameplay\n' "$GAMEPLAY_BINARY_SHA256" | sha256sum -c -
COPY workers/map_context/requirements.txt /opt/map-context/requirements.txt
RUN python3 -m venv /opt/map-context/venv && \
    /opt/map-context/venv/bin/pip install --no-cache-dir -r /opt/map-context/requirements.txt
COPY workers/map_context /opt/map-context/source/workers/map_context
ENV MAP_CONTEXT_PYTHON=/opt/map-context/venv/bin/python \
    MAP_CONTEXT_SOURCE=/opt/map-context/source \
    MAP_CONTEXT_APPROVED_PARSER=${GAMEPLAY_BINARY_SHA256} \
    PYTHONDONTWRITEBYTECODE=1
RUN chmod -R a+rX /opt/map-context/source && \
    cd /opt/map-context/source && \
    /opt/map-context/venv/bin/python -m unittest workers.map_context.test_map_context workers.map_context.test_batch -q
USER 1000:1000
RUN test "$(id -u)" = 1000 && \
    test -x /opt/map-context/source/workers/map_context/integration/gameplay-with-context.sh && \
    test -x /opt/map-context/source/workers/map_context/integration/gameplay-stage.sh && \
    cd /opt/map-context/source && \
    /opt/map-context/venv/bin/python -m workers.map_context.batch --help >/dev/null && \
    python3 /app/dispatch.py --help >/dev/null
ENTRYPOINT ["/opt/map-context/source/workers/map_context/integration/gameplay-with-context.sh"]
CMD ["/archive", "--extractor", "/usr/local/bin/tf2-gameplay"]
