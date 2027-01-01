"""Ensure a generated image-only bundle keeps the canonical topology."""
import importlib.util
import json
import os
import re
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("docker_release", ROOT / "scripts/docker-release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_oci_has_no_host_configuration_and_forwards_interpolation(self):
        version = (ROOT / "VERSION").read_text().strip()
        with patch.dict(os.environ, {"LEARNGRAPH_MASTER_KEY": "private-do-not-publish"}):
            model = release.oci_model(ROOT, version, "ghcr.io/sunnyboy-y/learngraph", "SunnyBoy-y/LearnGraph")
        text = json.dumps(model)
        self.assertNotIn("private-do-not-publish", text)
        updater = model["services"]["release-updater"]
        self.assertNotIn("env_file", updater)
        self.assertIn(release.OCI_COMPOSE_FILE, updater["command"])
        self.assertEqual(updater["labels"][release.OCI_LABEL],
                         f"oci://ghcr.io/sunnyboy-y/learngraph:{version}-compose")
        self.assertTrue(set(re.findall(r"\$\{([A-Za-z_][A-Za-z0-9_]*)", text))
                        <= set(updater["environment"]))
        for service in model["services"].values():
            self.assertNotIn("build", service)
            for mount in service.get("volumes", []):
                if mount["type"] == "bind":
                    self.assertEqual(mount["source"], "/var/run/docker.sock")
                    self.assertEqual(mount["target"], "/var/run/docker.sock")

    def test_oci_updater_reproduces_user_configuration_without_dotenv(self):
        version = (ROOT / "VERSION").read_text().strip()
        model = release.oci_model(ROOT, version, "ghcr.io/sunnyboy-y/learngraph", "SunnyBoy-y/LearnGraph")
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("LEARNGRAPH_", "COMPOSE_", "LG_"))}
        env.update(COMPOSE_PROJECT_NAME="oci-test", LEARNGRAPH_PORT="28500",
                   LEARNGRAPH_PREVIEW_PORT="28501", LEARNGRAPH_LISTEN_HOST="0.0.0.0",
                   LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN="http://nas.local:28501",
                   LEARNGRAPH_CORS_ORIGINS='["http://nas.local:28500"]',
                   LEARNGRAPH_MASTER_KEY="literal-$cash-${not_an_environment_variable}")
        with TemporaryDirectory() as folder:
            path = Path(folder) / "compose.json"
            path.write_text(json.dumps(model), encoding="utf-8")
            command = ["docker", "compose", "--env-file", os.devnull, "-f", str(path),
                       "config", "--format", "json"]
            host = json.loads(subprocess.check_output(command, env=env))
            # `config` escapes dollars for a second Compose parse; Docker's
            # actual container environment has the unescaped literal values.
            forwarded = host['services']['release-updater']['environment']
            self.assertIsNone(forwarded['LEARNGRAPH_MAX_UPLOAD_BYTES'])
            sidecar_env = {**env, **{k: v.replace("$$", "$") for k, v in forwarded.items() if v is not None}}
            sidecar = json.loads(subprocess.check_output(command, env=sidecar_env))
            self.assertEqual(host, sidecar)
            self.assertEqual(host["services"]["app"]["ports"][0]["published"], "28500")
            self.assertEqual(host["services"]["app"]["environment"]["LEARNGRAPH_MASTER_KEY"],
                             env["LEARNGRAPH_MASTER_KEY"].replace("$", "$$"))
            overrides = {'LEARNGRAPH_MAX_UPLOAD_BYTES': '3145728', 'LEARNGRAPH_SQLITE_ROLLBACK_DAYS': '2'}
            configured = json.loads(subprocess.check_output(command, env={**env, **overrides}))
            for key, value in overrides.items():
                self.assertEqual(configured['services']['release-updater']['environment'][key], value)
                self.assertEqual(configured['services']['app']['environment'][key], value)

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
