"""Publish an unexpanded Compose artifact using the standard OCI manifest types.

Compose 5.5/5.8 publish tries to decode interpolated ports, sizes and durations
without interpolation during its secret scan. Validate normally, then use ORAS
to upload the original bytes; never publish the resolved environment instead.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

COMPOSE_ARTIFACT = "application/vnd.docker.compose.project"
COMPOSE_LAYER = "application/vnd.docker.compose.file+yaml"
COMPOSE_CONFIG = "application/vnd.docker.compose.config.empty.v1+json"


def publish(file: Path, reference: str, *, plain_http: bool = False) -> None:
    if not re.fullmatch(r"[a-z0-9][a-z0-9./:_-]*", reference):
        raise ValueError("Expected an OCI repository:tag")
    if plain_http and not reference.startswith(("localhost:", "127.0.0.1:")):
        raise ValueError("Plain HTTP is restricted to the loopback integration registry")
    payload = file.read_bytes()
    model = json.loads(payload)
    for service in model["services"].values():
        if "build" in service or "env_file" in service:
            raise ValueError("Only source-free generated configurations may be published")
    # --env-file prevents the publisher's local .env from entering validation.
    # The validated model is not serialized: payload still contains placeholders.
    subprocess.run(["docker", "compose", "--env-file", os.devnull, "-f", str(file.resolve()),
                    "config", "--quiet"], check=True)
    compose_version = subprocess.check_output(["docker", "compose", "version", "--short"],
                                              text=True).strip()
    with tempfile.TemporaryDirectory(prefix="lg-compose-oci-") as directory:
        root = Path(directory)
        (root / "compose.yaml").write_bytes(payload)
        (root / "config.json").write_bytes(b"{}")
        (root / "annotations.json").write_text(json.dumps({"compose.yaml": {
            "com.docker.compose.file": "docker-compose.oci.yml",
            "com.docker.compose.version": compose_version,
        }}), encoding="utf-8")
        command = [os.environ.get("ORAS_BINARY", "oras"), "push", "--artifact-type", COMPOSE_ARTIFACT,
                   "--config", "config.json:" + COMPOSE_CONFIG,
                   "--annotation-file", "annotations.json"]
        if plain_http:
            command.append("--plain-http")
        subprocess.run([*command, reference, "compose.yaml:" + COMPOSE_LAYER], cwd=root, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", type=Path, required=True)
    parser.add_argument("--reference", required=True)
    parser.add_argument("--plain-http", action="store_true", help="Loopback fixture registry only")
    args = parser.parse_args()
    publish(args.file, args.reference, plain_http=args.plain_http)


if __name__ == "__main__":
    main()
