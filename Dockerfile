FROM python:3.13-slim
LABEL org.opencontainers.image.source="https://github.com/ycansener/appmagnifique" \
      org.opencontainers.image.version="0.4.0" \
      org.opencontainers.image.description="Self-hosted project-scoped telemetry and dashboards"
WORKDIR /app
COPY appmagnifique /app/appmagnifique
RUN groupadd --gid 10001 appmagnifique \
    && useradd --uid 10001 --gid 10001 --create-home appmagnifique \
    && mkdir /data && chown appmagnifique:appmagnifique /data
# Startup prepares root-owned mounts, then drops to UID/GID 10001 before opening SQLite.
USER root
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APPMAGNIFIQUE_CONTAINER=true \
    APPMAGNIFIQUE_HOST=0.0.0.0 \
    APPMAGNIFIQUE_PROJECTS=[] \
    APPMAGNIFIQUE_DB=/data/appmagnifique.sqlite3
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
    CMD python -m appmagnifique.healthcheck || exit 1
CMD ["python", "-m", "appmagnifique"]
