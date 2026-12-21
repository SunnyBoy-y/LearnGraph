# Build context: the tagged release's updater directory, staged by CI.
FROM docker:29-cli
RUN apk add --no-cache python3 ca-certificates && docker compose version
COPY __init__.py __main__.py agent.py /opt/learngraph/updater/
COPY install.py /opt/learngraph/install.py
COPY deployment/ /opt/learngraph/deployment/
ENV PYTHONPATH=/opt/learngraph PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HOME=/tmp
ENTRYPOINT ["python3", "-P", "-m", "updater"]
