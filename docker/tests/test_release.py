"""Ensure a generated image-only bundle keeps the canonical topology."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("docker_release", ROOT / "scripts/docker-release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_release_keeps_services_and_never_requires_a_local_build(self):
        version = (ROOT / "VERSION").read_text().strip()
        model = release.release_model(ROOT, version, "ghcr.io/sunnyboy-y/learngraph")
        self.assertEqual(set(model["services"]), {"app", "egress-proxy", "sandboxd",
                         "release-updater", "feishu-listener", "database-migration-agent"})
        for service in model["services"].values():
            self.assertNotIn("build", service)
            self.assertNotIn(":local", service["image"])
        self.assertIn(version + "-runner", model["services"]["app"]["environment"]["LEARNGRAPH_SANDBOX_PREBUILT_IMAGE"])
        self.assertTrue(model["networks"]["learngraph-egress"]["internal"])
        for name in ("app", "egress-proxy"):
            self.assertFalse(any(v["target"] == "/var/run/docker.sock"
                                 for v in model["services"][name]["volumes"]))
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "docker-compose.yml").write_text(json.dumps(model), encoding="utf-8")
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith(("LEARNGRAPH_", "COMPOSE_", "LG_"))}
            env["COMPOSE_PROJECT_NAME"] = "learngraph"
            env["LG_DEPLOY_DIR"] = "/opt/learngraph/deploy"
            resolved = json.loads(subprocess.check_output(["docker", "compose", "config", "--format", "json"],
                                 cwd=root, env=env, text=True, encoding="utf-8"))
            for service in resolved["services"].values():
                self.assertTrue(service["image"].startswith("ghcr.io/sunnyboy-y/learngraph:"))
            updater = resolved["services"]["release-updater"]
            self.assertEqual(updater["environment"]["COMPOSE_PROJECT_NAME"], "learngraph")
            self.assertEqual(updater["environment"]["LEARNGRAPH_IMAGE"], f"ghcr.io/sunnyboy-y/learngraph:{version}")

    def test_invalid_version_cannot_generate_a_release(self):
        with self.assertRaises(ValueError):
            release.release_model(ROOT, "v999.0.0", "ghcr.io/sunnyboy-y/learngraph")

    def test_stale_deployment_version_cannot_override_a_source_build(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "docker-compose.yml").write_bytes((ROOT / "docker-compose.yml").read_bytes())
            (root / ".env").write_text("LEARNGRAPH_APP_VERSION=v0.8.4\n", encoding="utf-8")
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith(("LEARNGRAPH_", "COMPOSE_", "LG_"))}
            env["LEARNGRAPH_APP_VERSION"] = "v0.8.5"
            model = json.loads(subprocess.check_output(
                ["docker", "compose", "config", "--format", "json"],
                cwd=root, env=env, text=True, encoding="utf-8"))
            self.assertNotIn("APP_VERSION", model["services"]["app"]["build"]["args"])


if __name__ == "__main__":
    unittest.main()
