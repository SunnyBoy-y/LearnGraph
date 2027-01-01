"""Produce a source-free release bundle from the canonical Compose topology."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

OCI_COMPOSE_FILE = "/opt/learngraph/deployment/docker-compose.oci.yml"
OCI_LABEL = "io.learngraph.compose.oci"


def release_model(source: Path, version: str, image: str) -> dict:
    if not re.fullmatch(r"v[0-9]+\.[0-9]+(?:\.[0-9]+)?", version):
        raise ValueError("Expected a stable release tag, for example v0.8.5")
    if not re.fullmatch(r"(?:[a-z0-9][a-z0-9.-]*:[0-9]+/)?[a-z0-9][a-z0-9./_-]*", image):
        raise ValueError("Expected a registry/repository without a tag")
    if (source / "VERSION").read_text(encoding="utf-8").strip() != version:
        raise ValueError("Release tag must match the source VERSION")
    # Resolve anchors without importing the developer's .env, credentials, or
    # local paths. Retain interpolation for the NAS operator's own settings.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("LEARNGRAPH_", "COMPOSE_", "LG_"))}
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        (root / "docker-compose.yml").write_bytes((source / "docker-compose.yml").read_bytes())
        model = json.loads(subprocess.check_output(
            ["docker", "compose", "--env-file", os.devnull, "config",
             "--no-interpolate", "--no-path-resolution", "--format", "json"],
            cwd=root, env=env, text=True, encoding="utf-8",
        ))
    for key in list(model):
        if key.startswith("x-"):
            del model[key]
    app_image = f"${{LEARNGRAPH_IMAGE:-{image}:{version}}}"
    for name, service in model["services"].items():
        service.pop("build", None)
        service["image"] = app_image
        if name == "sandboxd":
            service["image"] = f"${{LEARNGRAPH_SANDBOXD_IMAGE:-{image}:{version}-sandboxd}}"
        elif name == "release-updater":
            service["image"] = f"${{LEARNGRAPH_UPDATER_IMAGE:-{image}:{version}-updater}}"
            service["environment"]["LEARNGRAPH_IMAGE"] = app_image
            service["environment"]["COMPOSE_PROJECT_NAME"] = "${COMPOSE_PROJECT_NAME:-learngraph}"
            service["env_file"] = [{"path": ".env", "required": False}]
    app = model["services"]["app"]
    app["environment"]["LEARNGRAPH_SANDBOX_PREBUILT_IMAGE"] = (
        f"${{LEARNGRAPH_SANDBOX_PREBUILT_IMAGE:-{image}:{version}-runner}}"
    )
    # This optional host-side bridge is absent on a Docker-only NAS. In
    # particular, do not let Docker create a directory in place of its token.
    app["volumes"] = [v for v in app["volumes"]
                        if v.get("target") != "/run/secrets/host-bridge-token"]
    app["environment"].pop("LEARNGRAPH_HOST_BRIDGE_TOKEN_FILE", None)
    model.get("networks", {}).get("default", {}).pop("name", None)
    for name, volume in model.get("volumes", {}).items():
        if volume and volume.get("name") == f"learngraph_{name}":
            volume.pop("name")
    return model


def oci_model(source: Path, version: str, image: str, repository: str) -> dict:
    """A remote Compose project with no checkout or host config-file mounts."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
        raise ValueError("Expected a GitHub owner/repository")
    model = release_model(source, version, image)
    updater = model["services"]["release-updater"]
    updater.pop("env_file", None)
    updater["working_dir"] = "/opt/learngraph/deploy"
    updater["environment"]["LG_DEPLOY_DIR"] = "/opt/learngraph/deploy"
    updater["labels"] = {OCI_LABEL: f"oci://{image}:{version}-compose"}
    updater["command"] = ["--sidecar", "--interval", "1200",
                          "--compose-file", OCI_COMPOSE_FILE,
                          "--repository", repository, "--image", image]
    updater["volumes"] = [
        mount for mount in updater["volumes"]
        if mount["target"] == "/var/run/docker.sock"
    ] + [{"type": "volume", "source": "updater-state",
          "target": "/opt/learngraph/deploy/data/updater"}]
    # OCI resources live in Compose's private cache, not the user's cwd.
    # Reproduce interpolation inside the updater without a host .env mount.
    # Preserve placeholders: publishing must never bake in CI/user secrets.
    variables = set(re.findall(r"\$\{([A-Za-z_][A-Za-z0-9_]*)", json.dumps(model)))
    # Keep optional pass-through values unset. Substituting an empty string
    # changes the second Compose parse and overrides restored profile settings.
    for service in model['services'].values():
        for variable, value in service.get('environment', {}).items():
            if value is None and variable.startswith('LEARNGRAPH_'):
                updater['environment'].setdefault(variable, None)
    for variable in sorted(variables):
        updater["environment"].setdefault(variable, f"${{{variable}:-}}")
    return model


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path.cwd())
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--image", default="ghcr.io/sunnyboy-y/learngraph")
    parser.add_argument("--repository", default="SunnyBoy-y/LearnGraph")
    args = parser.parse_args()
    model = release_model(args.source.resolve(), args.version, args.image)
    oci = oci_model(args.source.resolve(), args.version, args.image, args.repository)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "docker-compose.yml").write_text(
        json.dumps(model, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (args.output / "VERSION").write_text(args.version + "\n", encoding="utf-8")
    (args.output / "docker-compose.oci.yml").write_text(
        json.dumps(oci, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Release bundle generated: {args.output}")


if __name__ == "__main__":
    main()
