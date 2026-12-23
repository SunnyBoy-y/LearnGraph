#!/bin/sh
set -eu

# A tarball stream can be reset after npm's request retries have finished.
# Retry the complete locked install, reusing verified tarballs in the cache.
attempt=1
while [ "$attempt" -le 3 ]; do
    printf 'Installing locked npm dependencies (attempt %s/3)\n' "$attempt"
    if npm ci --no-audit --no-fund --prefer-offline \
        --maxsockets=4 --fetch-retries=3 \
        --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=10000 \
        --fetch-timeout=120000; then
        exit 0
    else
        status=$?
    fi
    if [ "$attempt" -eq 3 ]; then
        printf 'npm ci failed after %s attempts (exit %s). Check build network or NPM_REGISTRY.\n' \
            "$attempt" "$status" >&2
        exit "$status"
    fi
    printf 'npm ci failed (exit %s); retrying with the existing download cache.\n' "$status" >&2
    sleep "$((attempt * 5))"
    attempt=$((attempt + 1))
done
