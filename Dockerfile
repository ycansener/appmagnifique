FROM python:3.13-slim
WORKDIR /app
COPY appmagnifique /app/appmagnifique
RUN useradd --uid 10001 --create-home appmagnifique \
    && mkdir /data && chown appmagnifique:appmagnifique /data
USER appmagnifique
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APPMAGNIFIQUE_HOST=0.0.0.0 \
    APPMAGNIFIQUE_DB=/data/appmagnifique.sqlite3
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3)" || exit 1
CMD ["python", "-m", "appmagnifique"]
