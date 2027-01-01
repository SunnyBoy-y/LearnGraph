# Use Docker's bundled BuildKit frontend; no external syntax image is required.
# This avoids a bootstrap pull through registry mirrors before the build starts.
# LearnGraph application image: Vite production build + FastAPI.
#
# The sandbox runner (backend/sandbox/Dockerfile) stays a separate image.
# This file packages the product UI and API for self-hosted Compose deploys.
#
# NOTE: the uv 镜像引用必须带 digest 锁定（tag 引用每次构建都会回源
# ghcr.io 重新解析 tag，网络抖动会以 `Head .../manifests/0.12: EOF` 失败；
# digest 引用优先命中 BuildKit 本地内容库，无需 registry 往返）。

# Defaults remain Docker Hub; Compose can override the complete image references
# when the host's transparent registry mirror fails authentication.
ARG NODE_IMAGE=node:22-bookworm-slim
ARG PYTHON_IMAGE=python:3.12-slim-bookworm

FROM ${NODE_IMAGE} AS frontend

WORKDIR /frontend

ARG NPM_REGISTRY=https://registry.npmjs.org
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=bind,source=docker/npm-ci.sh,target=/tmp/npm-ci.sh \
    NPM_CONFIG_REGISTRY="${NPM_REGISTRY}" sh /tmp/npm-ci.sh

# Only the production Vite entry, assets and build scripts affect this stage.
COPY frontend/index.html frontend/vite.config.ts frontend/tsconfig*.json ./
COPY frontend/scripts/build-code-trainer.mjs frontend/scripts/fluent-emoji-assets.ts ./scripts/
COPY frontend/licenses/ ./licenses/
COPY frontend/public/ ./public/
COPY frontend/src/ ./src/
# Same-origin /api/v1. Leave empty so the browser never hard-codes a backend host.
ENV VITE_API_BASE_URL=
ARG SOURCE_CACHE_BUST=dev
RUN echo "LearnGraph source cache: ${SOURCE_CACHE_BUST}"
RUN npm run build

FROM ${NODE_IMAGE} AS runtime-libs

WORKDIR /opt/learngraph/runtime-libs-build
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY runtime-libs/package.json runtime-libs/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=bind,source=docker/npm-ci.sh,target=/tmp/npm-ci.sh \
    NPM_CONFIG_REGISTRY="${NPM_REGISTRY}" sh /tmp/npm-ci.sh
COPY scripts/sync-runtime-libs.mjs /tmp/sync-runtime-libs.mjs
RUN LEARNGRAPH_RUNTIME_LIBS_OUT=/opt/learngraph/runtime-libs \
    LEARNGRAPH_RUNTIME_LIBS_NODE_MODULES=/opt/learngraph/runtime-libs-build/node_modules \
    node /tmp/sync-runtime-libs.mjs

FROM ${PYTHON_IMAGE} AS uv-base
COPY --from=ghcr.io/astral-sh/uv:0.12@sha256:e85be844203885286c60ffad8a858d48afb6c5a5c237ca0e67f12e74b8f174b1 /uv /bin/uv

WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=0 \
    UV_HTTP_TIMEOUT=300 \
    UV_CONCURRENT_DOWNLOADS=2 \
    UV_PROJECT_ENVIRONMENT=/app/.venv

# Isolate application metadata from the expensive dependency installation.
FROM uv-base AS backend-requirements
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv export --frozen --no-dev --no-emit-project --no-header --no-annotate \
    --extra voice --extra database-migration --extra feishu -o requirements.txt

FROM uv-base AS backend
COPY --from=backend-requirements /app/requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv /app/.venv && uv pip sync --python /app/.venv/bin/python --require-hashes requirements.txt

ARG SOURCE_CACHE_BUST=dev
RUN echo "LearnGraph backend source cache: ${SOURCE_CACHE_BUST}"
COPY backend/app ./app
COPY backend/sandbox ./sandbox

FROM ${PYTHON_IMAGE} AS release-version
ARG APP_VERSION=v0.8.6
COPY VERSION /VERSION
RUN python -c "import os,pathlib; expected=pathlib.Path('/VERSION').read_text().strip(); assert os.environ['APP_VERSION']==expected, 'APP_VERSION must exactly match VERSION / GitHub Release tag'"

# Build from the same verified source and options as the desktop packages.
FROM ${PYTHON_IMAGE} AS sqlite-runtime
ARG DEBIAN_MIRROR=deb.debian.org
RUN --mount=type=cache,id=learngraph-sqlite-apt,target=/var/cache/apt,sharing=locked \
    sed -i "s|http://deb.debian.org|https://${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends gcc libc6-dev
COPY docker/sqlite /sqlite
RUN python -I -B /sqlite/runtime.py build

FROM ${PYTHON_IMAGE} AS runtime

# 可选：国内构建时用 DEBIAN_MIRROR 覆盖 deb.debian.org（Fastly 线路偶发 502，
# 例如 --build-arg DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn）。
# 无论默认源或自定义源遇到 502 / 超时，都会自动在候选镜像间回退重试。
ARG DEBIAN_MIRROR=deb.debian.org
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    set -eu; \
    cp /etc/apt/sources.list.d/debian.sources /tmp/debian.sources.orig; \
    { \
        echo 'Acquire::Retries "4";'; \
        echo 'Acquire::http::Timeout "30";'; \
        echo 'Acquire::https::Timeout "30";'; \
        echo 'Acquire::http::Pipeline-Depth "0";'; \
        echo 'Acquire::ForceIPv4 "true";'; \
    } > /etc/apt/apt.conf.d/99retries; \
    preferred_mirror="${DEBIAN_MIRROR:-deb.debian.org}"; \
    WORKING_DEBIAN_MIRROR=""; \
    set_debian_mirror() { \
        cp /tmp/debian.sources.orig /etc/apt/sources.list.d/debian.sources; \
        if [ "$1" != "deb.debian.org" ]; then \
            sed -i "s|deb\.debian\.org|$1|g" /etc/apt/sources.list.d/debian.sources; \
        fi; \
    }; \
    apt_install() { \
        mirrors="${WORKING_DEBIAN_MIRROR:-$preferred_mirror}"; \
        for fallback in "$preferred_mirror" deb.debian.org mirrors.aliyun.com mirrors.ustc.edu.cn mirrors.tuna.tsinghua.edu.cn mirrors.huaweicloud.com; do \
            case " $mirrors " in \
                *" $fallback "*) ;; \
                *) mirrors="$mirrors $fallback" ;; \
            esac; \
        done; \
        for mirror in $mirrors; do \
            echo "Trying Debian apt mirror: $mirror"; \
            set_debian_mirror "$mirror"; \
            rm -rf /var/lib/apt/lists/*; \
            if apt-get update; then \
                for attempt in 1 2; do \
                    if DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"; then \
                        WORKING_DEBIAN_MIRROR="$mirror"; \
                        return 0; \
                    fi; \
                    sleep 2; \
                done; \
            fi; \
            echo "Debian apt mirror failed: $mirror" >&2; \
        done; \
        return 1; \
    }; \
    apt_install tini ca-certificates curl ffmpeg chromium fonts-noto-cjk libatomic1 \
        tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim tesseract-ocr-chi-tra; \
    install -d /usr/share/postgresql-common/pgdg; \
    pgdg_key_ok=0; \
    for key_url in \
        https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        https://mirrors.aliyun.com/postgresql/repos/apt/ACCC4CF8.asc; do \
        if curl --fail --location --connect-timeout 15 --max-time 60 --retry 3 \
            -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc "$key_url"; then \
            pgdg_key_ok=1; \
            break; \
        fi; \
    done; \
    [ "$pgdg_key_ok" -eq 1 ]; \
    pg_ok=0; \
    for pg_repo in \
        https://apt.postgresql.org/pub/repos/apt \
        https://mirrors.aliyun.com/postgresql/repos/apt; do \
        echo "Trying PostgreSQL apt repo: $pg_repo"; \
        echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] ${pg_repo} bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
        if apt_install postgresql-client-18; then \
            pg_ok=1; \
            break; \
        fi; \
    done; \
    [ "$pg_ok" -eq 1 ]; \
    rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99retries /tmp/debian.sources.orig; \
    useradd --system --uid 1000 --create-home --home-dir /home/learngraph \
        --shell /usr/sbin/nologin learngraph; \
    mkdir -p /app /data; \
    chown learngraph:learngraph /app /data

WORKDIR /app

COPY --link --from=sqlite-runtime /libsqlite3.so.0 /usr/local/lib/libsqlite3.so.0
# Keep the large dependency layer independent of SQLite and system packages.
COPY --link --from=backend --chown=1000:1000 /app/.venv /app/.venv
RUN --mount=type=bind,from=sqlite-runtime,source=/sqlite,target=/sqlite \
    ldconfig && /app/.venv/bin/python -I -B /sqlite/runtime.py verify

# Keep assets in independent layers so backend edits and new release metadata
# do not cause the frontend or offline libraries to be repackaged.
COPY --link --from=frontend --chown=1000:1000 /frontend/dist /app/frontend-dist
COPY --link --from=runtime-libs --chown=1000:1000 /opt/learngraph/runtime-libs /opt/learngraph/runtime-libs
COPY --link --chmod=755 docker/entrypoint.sh /usr/local/bin/learngraph-entrypoint

# Pipecat 的句级切分（pipecat.utils.string.match_endofsentence → NLTK
# sent_tokenize）每次 LLM 文本帧都会调用，缺少 punkt_tab 时语音管线每轮抛
# ErrorFrame，并把上一轮答复重新拼进本轮 TTS 文本（用户会听到上一轮回答被
# 重复朗读）。官方下载要访问 raw.githubusercontent.com（构建/运行容器都不可达），
# 故直接内置最小语料：见 docker/nltk_data/.../README。
COPY --link --chown=1000:1000 docker/nltk_data /usr/local/share/nltk_data
ENV NLTK_DATA=/usr/local/share/nltk_data

COPY --link --from=backend --chown=1000:1000 /app/app /app/app
COPY --link --from=backend --chown=1000:1000 /app/sandbox /app/sandbox

ARG APP_VERSION=v0.8.6
ARG UPDATE_COMPATIBILITY=1
ARG SOURCE_REPOSITORY=https://github.com/SunnyBoy-y/LearnGraph
LABEL org.opencontainers.image.version=$APP_VERSION \
      org.opencontainers.image.source=$SOURCE_REPOSITORY \
      io.learngraph.update-compatibility=$UPDATE_COMPATIBILITY \
      io.learngraph.app-topology=combined-preview-v1 \
      io.learngraph.sqlite-layout=shards-v1 \
      io.learngraph.primary-database=sqlite-postgresql-v1
ENV LEARNGRAPH_APP_VERSION=$APP_VERSION
COPY --link --from=release-version /VERSION /app/VERSION

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    LEARNGRAPH_FRONTEND_DIST=/app/frontend-dist \
    LEARNGRAPH_RUNTIME_LIBS_ROOT=/opt/learngraph/runtime-libs \
    LEARNGRAPH_DATA_ROOT=/data \
    LEARNGRAPH_DATABASE_URL=sqlite:////data/learngraph.db \
    LEARNGRAPH_STORAGE_ROOT=/data/storage \
    LEARNGRAPH_MEMORY_ROOT=/data/memory \
    LEARNGRAPH_SANDBOX_WORKSPACE_ROOT=/data/sandbox-workspaces \
    LEARNGRAPH_SANDBOX_EGRESS_POLICY_DIR=/data/egress-policies \
    LEARNGRAPH_SECRET_PROVIDER=environment \
    LEARNGRAPH_DEPLOYMENT_PROFILE=self_hosted_team

USER root
EXPOSE 8000 8001

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
    CMD python -m app.container_runtime health

ENTRYPOINT ["tini", "--", "learngraph-entrypoint"]
CMD ["python", "-m", "app.container_runtime"]
