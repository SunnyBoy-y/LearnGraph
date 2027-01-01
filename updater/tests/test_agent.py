from __future__ import annotations

import io
import json
import hashlib
import os
from pathlib import Path
import tempfile
import sqlite3
import subprocess
import sys
import threading
import unittest
from contextlib import closing
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from http.server import ThreadingHTTPServer

from updater.agent import Agent, COMPAT_LABEL, DATABASE_LABEL, DATABASE_CAPABILITY, LEGACY_SQLITE_GUARD, SERVICES, TOPOLOGY_LABEL, COMBINED_TOPOLOGY, UpdateError, handler, main, process_lock, version


class FakeAgent(Agent):
    def __init__(self, root):
        super().__init__(root, "SunnyBoy-y/LearnGraph", "ghcr.io/sunnyboy-y/learngraph")
        self.running = "old"
        self.operations = []
        self.break_target = False
        self.break_rollback = False
        self.target_compatibility = "1"
        self.target_topology = COMBINED_TOPOLOGY
        self.break_backup = False
        self.break_preflight = False
        self.state["releases"] = [{"version": "v1.1.0"}]

    def services(self):
        return SERVICES

    def containers(self):
        return {name: {"Id": name, "Image": self.running, "Config": {"Labels": {
            "org.opencontainers.image.version": "v1.0.0" if self.running == "old" else "v1.1.0",
        }}} for name in self.services()}

    def current(self):
        return {"version": "v1.0.0" if self.running == "old" else "v1.1.0", "image": self.running, "compatibility": "1"}

    def verify_configuration(self, containers):
        pass

    def image_info(self, image):
        return {"Id": "new" if ":v1.1.0" in image else image, "Config": {"Labels": {
            COMPAT_LABEL: self.target_compatibility if image != "old" else "1",
            TOPOLOGY_LABEL: self.target_topology,
            "org.opencontainers.image.version": "v1.0.0" if image == "old" else "v1.1.0",
            "org.opencontainers.image.source": "https://github.com/SunnyBoy-y/LearnGraph",
        }}}

    def command(self, args, timeout=60):
        self.operations.append(args)
        if args[0] == "run" and self.break_preflight:
            raise UpdateError("Injected image configuration failure", 503)
        return ""

    def backup(self, job, container):
        self.operations.append(["backup"])
        if self.break_backup:
            raise UpdateError("Backup failed")

    def replace(self, images):
        # Simulate a failure AFTER a partial container replacement.
        persisted = json.loads(self.state_file.read_text(encoding="utf-8"))
        assert persisted["jobs"][-1]["status"] in {"applying", "rolling_back"}
        self.operations.append(["replace", images["app"]])
        self.write_images(images)
        self.running = images["app"]
        if self.running == "new" and self.break_target:
            raise UpdateError("New image unhealthy")
        if self.running == "old" and self.break_rollback:
            raise UpdateError("Old image unhealthy")


class AgentTests(unittest.TestCase):
    def test_legacy_checks_reject_activation_and_sealed_source_under_optimization(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "test.db"
            with closing(sqlite3.connect(database)) as db:
                db.execute("CREATE TABLE _lg_database_fence(singleton INTEGER PRIMARY KEY,sealed INTEGER)")
                db.execute("INSERT INTO _lg_database_fence VALUES(1,1)")
                db.commit()
            env = {**os.environ, "LEARNGRAPH_DATABASE_URL":"sqlite:///"+database.as_posix(), "LEARNGRAPH_DATABASE_MIGRATION_STATE_DIR":str(root)}
            for activated in [False, True]:
                if activated: (root / "active.json").write_text("{}")
                result = subprocess.run([sys.executable,"-O","-c",LEGACY_SQLITE_GUARD + "\nsrc.close()"],env=env,capture_output=True,text=True)
                self.assertNotEqual(result.returncode,0)
                self.assertIn("RuntimeError",result.stderr)
                self.assertIn("activation" if activated else "Sealed SQLite",result.stderr)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = FakeAgent(Path(self.tmp.name))

    def submit_sync(self, **kwargs):
        # Keep real acceptance persistence/idempotency, execute deterministically.
        with patch("updater.agent.threading.Thread"):
            job = self.agent.submit(request_id="a" * 16, **kwargs)
        self.agent.execute(job["id"])
        return self.agent.state["jobs"][-1]

    def test_version_comparison_is_numeric_and_stable_only(self):
        self.assertEqual(version("v0.5"), version("0.5.0"))
        self.assertGreater(version("v0.5.1"), version("v0.5"))
        self.assertGreater(version("v1.10.0"), version("v1.9.9"))
        for value in ["v1.0.0-rc.1", "v01.0.0", "latest", "v1;sh", "../1.0.0"]:
            with self.assertRaises(ValueError):
                version(value)

    def test_explicit_backup_keeps_pins_backup_and_managed_compose_selection(self):
        job = self.submit_sync(target="v1.1.0", backup_before_update=True)
        self.assertEqual(job["status"], "succeeded")
        self.assertEqual(job["previous_images"], dict.fromkeys(SERVICES, "old"))
        operations = self.agent.operations
        self.assertLess(next(i for i, op in enumerate(operations) if op[0] == "pull"), operations.index(["backup"]))
        self.assertLess(operations.index(["backup"]), operations.index(["replace", "new"]))
        selection = json.loads(self.agent.override.read_text())
        self.assertEqual(selection["services"]["preview"]["image"], "new")

    def test_sqlite_layout_cutover_cannot_fall_back_to_legacy_on_timeout(self):
        from updater.agent import LAYOUT_LABEL, SQLITE_LAYOUT
        original = self.agent.image_info
        def image_info(image):
            info = original(image)
            if info['Id'] == 'new':
                info['Config']['Labels'][LAYOUT_LABEL] = SQLITE_LAYOUT
            return info
        self.agent.break_target = True
        with patch.object(self.agent, 'image_info', side_effect=image_info):
            job = self.submit_sync(target='v1.1.0')
        self.assertEqual(job['status'], 'rollback_failed')
        self.assertNotIn(['replace', 'old'], self.agent.operations)
        current = self.agent.containers()
        for item in current.values():
            item['State'] = {'Health': {'Status': 'healthy'}}
        with patch.object(self.agent, 'containers', return_value=current):
            self.agent.restore(job)
        self.assertEqual(job['status'], 'succeeded')
        self.assertNotIn(['replace', 'old'], self.agent.operations)

    def test_health_failure_recovers_all_services(self):
        self.agent.break_target = True
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "rolled_back")
        self.assertEqual(self.agent.running, "old")
        self.assertIn("v1.1.0", self.agent.state["failed_versions"])
        self.assertNotIn(["backup"], self.agent.operations)

    def test_default_update_keeps_rollback_images_without_copying_database(self):
        self.agent.break_backup = True
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "succeeded")
        self.assertFalse(job["backup_before_update"])
        self.assertEqual(job["previous_images"], dict.fromkeys(SERVICES, "old"))
        self.assertNotIn(["backup"], self.agent.operations)

    def test_image_selection_synchronizes_version_on_upgrade_and_rollback(self):
        (self.agent.root / "VERSION").write_text("v0.8.5\n", encoding="utf-8")
        for image, expected in [("new", "v1.1.0"), ("old", "v1.0.0")]:
            self.agent.write_images(dict.fromkeys(SERVICES, image))
            selected = json.loads(self.agent.override.read_text())["services"]
            for service in SERVICES:
                self.assertEqual(selected[service]["environment"]["LEARNGRAPH_APP_VERSION"], expected)

    def test_invalid_image_version_does_not_overwrite_previous_selection(self):
        self.agent.write_images(dict.fromkeys(SERVICES, "old"))
        before = self.agent.override.read_bytes()
        with patch.object(self.agent, "image_info", return_value={"Config": {"Labels": {}}}):
            with self.assertRaisesRegex(UpdateError, "版本"):
                self.agent.write_images(dict.fromkeys(SERVICES, "new"))
        self.assertEqual(self.agent.override.read_bytes(), before)

    def test_image_selection_preserves_operator_overrides_and_removes_stale_preview(self):
        self.agent.override.write_text(json.dumps({"services": {
            "app": {"image": "old", "environment": ["OPERATOR_SETTING=kept", "LEARNGRAPH_APP_VERSION=v0.8.5"]},
            "preview": {"image": "old"},
            "database-migration-agent": {"image": "old"},
        }}))
        self.agent.write_images({"app": "new", "egress-proxy": "new"})
        selected = json.loads(self.agent.override.read_text())["services"]
        self.assertEqual(selected["app"]["environment"]["OPERATOR_SETTING"], "kept")
        self.assertEqual(selected["database-migration-agent"]["image"], "old")
        self.assertNotIn("preview", selected)

    def test_null_environment_selection_can_be_repaired(self):
        self.agent.override.write_text(json.dumps({"services": {"app": {"image": "old", "environment": None}}}))
        self.agent.write_images({"app": "new", "egress-proxy": "new"})
        self.assertEqual(json.loads(self.agent.override.read_text())["services"]["app"]["environment"]["LEARNGRAPH_APP_VERSION"], "v1.1.0")

    def test_image_preflight_failure_keeps_old_services_and_skips_backup(self):
        self.agent.break_preflight = True
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "failed")
        self.assertEqual(self.agent.running, "old")
        self.assertNotIn(["backup"], self.agent.operations)
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_failed_rollback_blocks_updates_and_is_recovered_after_restart(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "rollback_failed")
        self.assertTrue(self.agent.active())
        with self.assertRaises(UpdateError):
            self.agent.submit(target="v1.1.0", request_id="blocked-during-recovery")
        restarted = FakeAgent(self.agent.root)
        restarted.running = "new"
        restarted.recover()
        self.assertEqual(restarted.state["jobs"][-1]["status"], "rolled_back")
        self.assertEqual(restarted.running, "old")

    def test_failed_rollback_retains_database_reservation(self):
        self.agent.break_target = self.agent.break_rollback = True
        with patch.object(self.agent, "database_status", return_value={"engine": "sqlite", "capability": DATABASE_CAPABILITY}), \
             patch.object(self.agent, "maintenance", return_value={}) as maintenance:
            job = self.submit_sync(target="v1.1.0")
        self.assertTrue(job["maintenance_reserved"])
        self.assertFalse(any(call.args[1] == "release" for call in maintenance.call_args_list))

    def test_poll_retries_pending_recovery_without_restarting_updater(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        self.agent.break_rollback = False
        job["recovery_retry_at"] = 0
        stop = Mock()
        stop.is_set.side_effect = [False, True]
        with patch.object(self.agent, "check"):
            self.agent.poll(stop, 3600)
        self.assertEqual(job["status"], "rolled_back")
        self.assertEqual(self.agent.running, "old")

    def test_background_recovery_never_cancels_a_live_queued_job(self):
        with patch("updater.agent.threading.Thread"):
            job = self.agent.submit(target="v1.1.0", request_id="live-queued-recovery")
        self.agent.retry_pending_recovery()
        self.assertEqual(self.agent.state["jobs"][-1]["id"], job["id"])
        self.assertEqual(self.agent.state["jobs"][-1]["status"], "queued")

    def test_historical_failed_rollback_cannot_rewind_a_later_successful_deployment(self):
        first = self.submit_sync(target="v1.1.0")
        first["status"] = "rolled_back"
        self.agent.running = "old"
        with patch("updater.agent.threading.Thread"):
            second = self.agent.submit(target="v1.1.0", request_id="later-successful-deployment")
        self.agent.execute(second["id"])
        first["status"] = "rollback_failed"
        self.agent.save()
        self.agent.operations.clear()
        self.agent.recover()
        self.assertEqual(self.agent.running, "new")
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))
        self.assertEqual(first["status"], "failed")

    def test_recovery_backoff_and_live_worker_are_respected(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        self.agent.break_rollback = False
        self.agent.operations.clear()
        self.agent.retry_pending_recovery()
        self.assertEqual(self.agent.operations, [])
        job["recovery_retry_at"] = 0
        with self.agent.operation_lock:
            self.agent.retry_pending_recovery()
        self.assertEqual(self.agent.operations, [])
        self.agent.retry_pending_recovery()
        self.assertEqual(job["status"], "rolled_back")

    def test_recovery_does_not_overwrite_an_external_deployment(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        self.agent.operations.clear()
        current = {"Image": "external-image", "Config": {"Labels": {}}}
        with patch.object(self.agent, "compose", return_value="external-container"), \
             patch.object(self.agent, "command", return_value=json.dumps([current])):
            self.agent.restore(job)
        self.assertEqual(job["status"], "rollback_failed")
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_rebuilt_healthy_deployment_closes_old_job_without_reverting_it(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        current = {name: {"Id": name, "Image": "rebuilt", "Config": {"Labels": {}},
                          "State": {"Health": {"Status": "healthy"}}} for name in SERVICES}
        self.agent.operations.clear()
        with patch.object(self.agent, "compose", return_value="rebuilt-container"), \
             patch.object(self.agent, "command", return_value=json.dumps([current["app"]])), \
             patch.object(self.agent, "containers", return_value=current):
            self.agent.restore(job)
        self.assertEqual(job["status"], "failed")
        self.assertTrue(job["external_deployment_reconciled"])
        self.assertFalse(self.agent.active())
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_rebuilt_base_configuration_archives_a_stale_image_selection(self):
        job = self.submit_sync(target="v1.1.0")
        before = json.loads(self.agent.override.read_text())
        actual = {name: {"Id": name, "Image": "rebuilt", "Config": {"Labels": {"com.docker.compose.config-hash": "base"}},
                         "State": {"Health": {"Status": "healthy"}}} for name in SERVICES}
        with patch.object(self.agent, "containers", return_value=actual), \
             patch.object(self.agent, "verify_configuration", side_effect=[UpdateError("stale selection"), None]), \
             patch.object(self.agent, "command", return_value="\n".join(name + " base" for name in SERVICES)):
            self.assertTrue(self.agent.reconcile_external_deployment(job))
        self.assertEqual(json.loads(self.agent.override.read_text()), {"services": {}})
        self.assertEqual(json.loads((self.agent.private / (job["id"] + "-superseded-compose.json")).read_text()), before)

    def test_recovery_does_not_adopt_an_unmatched_external_configuration(self):
        job = self.submit_sync(target="v1.1.0")
        before = self.agent.override.read_bytes()
        actual = {name: {"Id": name, "Image": "rebuilt", "Config": {"Labels": {"com.docker.compose.config-hash": "other"}},
                         "State": {"Health": {"Status": "healthy"}}} for name in SERVICES}
        with patch.object(self.agent, "containers", return_value=actual), \
             patch.object(self.agent, "verify_configuration", side_effect=UpdateError("stale selection")), \
             patch.object(self.agent, "command", return_value="\n".join(name + " base" for name in SERVICES)):
            with self.assertRaisesRegex(UpdateError, "Compose"):
                self.agent.reconcile_external_deployment(job)
        self.assertEqual(self.agent.override.read_bytes(), before)

    def test_poll_retries_maintenance_cleanup_before_the_next_release_check(self):
        def maintenance(container, operation, *args):
            if operation == "release":
                raise UpdateError("injected release failure")
            return {}
        with patch.object(self.agent, "database_status", return_value={"engine": "sqlite", "capability": DATABASE_CAPABILITY}), \
             patch.object(self.agent, "maintenance", side_effect=maintenance):
            job = self.submit_sync(target="v1.1.0")
        job["recovery_retry_at"] = 0
        stop = Mock()
        stop.is_set.side_effect = [False, False, True]
        with patch.object(self.agent, "maintenance", return_value={}), \
             patch.object(self.agent, "check") as check, \
             patch("updater.agent.time.monotonic", return_value=100):
            self.agent.poll(stop, 3600)
        self.assertFalse(job["maintenance_reserved"])
        self.assertEqual(check.call_count, 1)
        self.assertLessEqual(stop.wait.call_args.args[0], 15)

    def test_failed_rollback_is_never_reported_as_success(self):
        self.agent.break_target = self.agent.break_rollback = True
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "rollback_failed")

    def test_incompatible_database_never_replaces_containers(self):
        self.agent.target_compatibility = "2"
        job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "failed")
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_explicit_skip_only_skips_backup(self):
        self.agent.break_backup = True
        job = self.submit_sync(target="v1.1.0", backup_before_update=False)
        self.assertEqual(job["status"], "succeeded")
        self.assertNotIn(["backup"], self.agent.operations)
        self.assertIn(["replace", "new"], self.agent.operations)
        self.assertIn("previous_images", job)
        with patch("updater.agent.threading.Thread"):
            rollback = self.agent.submit(rollback_id=job["id"], request_id="rollback-request-12", backup_before_update=False)
        self.agent.execute(rollback["id"])
        self.assertEqual(self.agent.state["jobs"][-1]["status"], "succeeded")
        self.assertEqual(self.agent.running, "old")
        self.assertNotIn(["backup"], self.agent.operations)

    def test_sidecar_init_only_bootstraps_without_docker(self):
        root = Path(self.tmp.name) / "bootstrap"
        token = root / "data" / "updater" / "token"
        with patch.object(sys, "argv", ["updater", "--project-dir", str(root), "--sidecar", "--init-only"]), \
             patch.object(Agent, "command", side_effect=AssertionError("Docker access during bootstrap")), \
             patch.object(Agent, "recover", side_effect=AssertionError("Recovery during bootstrap")), \
             patch.dict(os.environ, {"HOSTNAME": "isolated"}, clear=True):
            main()
            original = token.read_bytes()
            self.assertFalse((token.parent / 'state.json').exists())
            self.assertGreaterEqual(len(original), 32)
            main()
            self.assertEqual(token.read_bytes(), original)

    def test_sidecar_startup_requires_validation_before_recovery(self):
        with patch.object(sys, "argv", ["updater", "--project-dir", self.tmp.name, "--sidecar"]), \
             patch.object(Agent, "configure_sidecar", side_effect=UpdateError("invalid mount")), \
             patch.object(Agent, "recover", side_effect=AssertionError("Recovery before validation")):
            with self.assertRaisesRegex(UpdateError, "invalid mount"):
                main()

    def test_windows_sidecar_requires_matching_mount_and_config(self):
        host = r"C:\Projects\LearnGraph"
        agent = self.agent
        agent.compose_files = ["docker-compose.yml"]
        mount = {"Destination": str(agent.root / "docker-compose.yml"), "Type": "bind",
                 "Source": host + r"\docker-compose.yml"}
        labels = {"com.docker.compose.project": "learngraph", "com.docker.compose.service": "release-updater",
                  "com.docker.compose.project.working_dir": host}
        own = {"Config": {"Labels": labels}, "Mounts": [mount]}
        with patch.dict(os.environ, {"HOSTNAME": "sidecar", "COMPOSE_PROJECT_NAME": "learngraph"}, clear=True), \
             patch.object(agent, "command", return_value=json.dumps([own])) as command:
            agent.configure_sidecar()
            self.assertEqual(agent.command_environment()["LEARNGRAPH_HOST_BRIDGE_TOKEN_FILE"],
                             host + r"\data\host-bridge\token")
            container = {"Config": {"Labels": {**labels, "com.docker.compose.config-hash": "original"}},
                         "State": {"Health": {"Status": "healthy"}}}
            with patch.object(agent, "compose", return_value="app original"):
                Agent.verify_configuration(agent, {"app": container})
                container["Config"]["Labels"]["com.docker.compose.config-hash"] = "changed"
                with self.assertRaises(UpdateError):
                    Agent.verify_configuration(agent, {"app": container})
            mount["Source"] = "/run/desktop/mnt/host/c/Projects/LearnGraph/docker-compose.yml"
            command.return_value = json.dumps([own])
            agent.configure_sidecar()
            mount["Source"] = r"C:\Other\docker-compose.yml"
            command.return_value = json.dumps([own])
            with self.assertRaises(UpdateError):
                agent.configure_sidecar()

    def test_oci_sidecar_uses_bundled_config_and_rejects_identity_or_hash_drift(self):
        bundled = "/opt/learngraph/deployment/docker-compose.oci.yml"
        agent = Agent(Path(self.tmp.name) / "oci", "SunnyBoy-y/LearnGraph",
                      "ghcr.io/sunnyboy-y/learngraph", [bundled])
        labels = {"com.docker.compose.project": "oci-test",
                  "com.docker.compose.service": "release-updater",
                  "com.docker.compose.project.working_dir": str(Path(self.tmp.name).resolve()),
                  "com.docker.compose.config-hash": "original",
                  "org.opencontainers.image.version": "v1.0.0",
                  "io.learngraph.compose.oci": "oci://ghcr.io/sunnyboy-y/learngraph:v1.0.0-compose"}
        own = {"Config": {"Labels": labels}, "Mounts": []}
        def command(args, timeout=60):
            if args[0] == "inspect":
                return json.dumps([own])
            self.assertEqual(args[-3:], ["config", "--hash", "release-updater"])
            return "release-updater original"
        with patch.dict(os.environ, {"HOSTNAME": "sidecar", "COMPOSE_PROJECT_NAME": "oci-test"}, clear=True), \
             patch.object(agent, "command", side_effect=command), \
             patch.object(Path, "is_file", return_value=True):
            agent.configure_sidecar()
            self.assertEqual(agent.host_root, Path(labels["com.docker.compose.project.working_dir"]))
            self.assertEqual(agent.override, agent.state_dir / "images.json")
            with patch.object(agent, "command", return_value="") as compose_command:
                agent.compose(["ps"])
                self.assertIn("--project-directory", compose_command.call_args.args[0])
                self.assertIn(str(agent.root), compose_command.call_args.args[0])
            for key, value in [("com.docker.compose.project", "foreign"),
                               ("io.learngraph.compose.oci", "oci://foreign/project:v1.0.0-compose"),
                               ("org.opencontainers.image.version", "v2.0.0"),
                               ("com.docker.compose.config-hash", "changed")]:
                with self.subTest(key=key):
                    original = labels[key]
                    labels[key] = value
                    with self.assertRaises(UpdateError):
                        agent.configure_sidecar()
                    labels[key] = original
            own["Mounts"] = [{"Type": "bind", "Source": "/other",
                              "Destination": "/opt/learngraph/deployment"}]
            with self.assertRaises(UpdateError):
                agent.configure_sidecar()
            own["Mounts"] = []
            with patch.object(Path, "is_file", return_value=False):
                with self.assertRaises(UpdateError):
                    agent.configure_sidecar()

    def test_failed_backup_never_replaces_containers(self):
        self.agent.break_backup = True
        job = self.submit_sync(target="v1.1.0", backup_before_update=True)
        self.assertEqual(job["status"], "failed")
        self.assertEqual(self.agent.running, "old")
        self.assertFalse(self.agent.override.exists())
        self.assertNotIn("v1.1.0", self.agent.state["failed_versions"])

    def test_pre_switch_docker_failure_does_not_blacklist_a_release(self):
        with patch.object(self.agent, "verify_configuration", side_effect=UpdateError("Docker temporarily unavailable", 503)):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "failed")
        self.assertEqual(self.agent.running, "old")
        self.assertNotIn("v1.1.0", self.agent.state["failed_versions"])

    def test_native_copy_checksum_failure_cleans_remote_artifact(self):
        job = {"id":"a"*24,"database":{"engine":"postgresql","capability":DATABASE_CAPABILITY}}
        info = {"sha256":hashlib.sha256(b"expected").hexdigest(),"bytes":8,"engine":"postgresql"}
        operations = []
        def command(args, timeout=60):
            operations.append(args)
            if args[0] == "cp": Path(args[2]).write_bytes(b"damaged!")
            return ""
        with patch.object(self.agent,"maintenance",return_value=info), patch.object(self.agent,"command",side_effect=command):
            with self.assertRaisesRegex(UpdateError,"校验结果不一致"):
                Agent.backup(self.agent,job,"owned-app")
        self.assertTrue(any(op[0]=="exec" and "unlink" in op[-1] for op in operations))
        self.assertNotIn("backup",job)

    def test_cleanup_failure_blocks_new_jobs_and_restart_retries_it(self):
        def maintenance(container, operation, *args):
            if operation == "release": raise UpdateError("injected release failure")
            return {}
        with patch.object(self.agent,"database_status",return_value={"engine":"sqlite","capability":DATABASE_CAPABILITY}), patch.object(self.agent,"maintenance",side_effect=maintenance):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"],"succeeded")
        self.assertTrue(job["maintenance_cleanup_required"] and self.agent.active())
        with self.assertRaises(UpdateError): self.agent.submit(target="v1.1.0",request_id="another-request-123")
        with patch.object(self.agent,"maintenance",return_value={}): self.agent.recover()
        self.assertFalse(self.agent.active())
        self.assertNotIn("maintenance_cleanup_required",job)

    def test_unpublished_or_injected_targets_are_rejected(self):
        for target in ["v9.0.0", "ghcr.io/evil/app:latest", "--help", "../v1"]:
            with self.assertRaises(UpdateError):
                self.agent.submit(target=target)

    def test_idempotency_returns_same_job_and_concurrent_job_is_rejected(self):
        with patch("updater.agent.threading.Thread") as worker:
            first = self.agent.submit(target="v1.1.0", request_id="test-request-12345")
            same = self.agent.submit(target="v1.1.0", request_id="test-request-12345")
            self.assertEqual(first["id"], same["id"])
            self.assertEqual(worker.call_count, 1)
            with self.assertRaises(UpdateError):
                self.agent.submit(target="v1.1.0", request_id="another-request-123")

    def test_manual_rollback_keeps_new_writes_and_disables_auto_install(self):
        original = self.submit_sync(target="v1.1.0")
        self.agent.state["auto_install"] = True
        self.agent.break_backup = False
        self.agent.operations.clear()
        with patch("updater.agent.threading.Thread"):
            job = self.agent.submit(rollback_id=original["id"], request_id="rollback-request-12")
        self.agent.execute(job["id"])
        result = self.agent.state["jobs"][-1]
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(self.agent.running, "old")
        self.assertFalse(self.agent.state["auto_install"])
        self.assertEqual([op[0] for op in self.agent.operations].count("backup"), 0)
        self.assertFalse(any(op[0] == "pull" for op in self.agent.operations))

    def test_postgresql_rejects_a_target_without_database_capability(self):
        database = {"engine": "postgresql", "activation_id": "one-way", "identity": "same-server", "capability": DATABASE_CAPABILITY}
        with patch.object(self.agent, "database_status", return_value=database):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "failed")
        self.assertIn("禁止", job["error"])
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_completed_job_reservation_must_be_released_before_next_update(self):
        job = self.submit_sync(target="v1.1.0")
        job["maintenance_reserved"] = True
        with self.assertRaisesRegex(UpdateError, "已有更新任务"):
            self.agent.submit(target="v1.1.0", request_id="different-request-id")
        job["maintenance_reserved"] = False
        self.assertFalse(self.agent.active())

    def test_postgresql_route_change_rolls_back_images_and_preserves_database(self):
        database = {"engine": "postgresql", "activation_id": "one-way", "identity": "same-server", "capability": DATABASE_CAPABILITY}
        image_info = self.agent.image_info
        def capable(image):
            result = image_info(image)
            result["Config"]["Labels"][DATABASE_LABEL] = DATABASE_CAPABILITY
            return result
        with patch.object(self.agent, "image_info", side_effect=capable), patch.object(self.agent, "maintenance", return_value={}), patch.object(self.agent, "database_status", side_effect=[database, {"engine": "sqlite"}, database]):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "rolled_back")
        self.assertEqual(self.agent.running, "old")
        self.assertFalse(job["maintenance_reserved"])
        self.assertEqual([op[0] for op in self.agent.operations].count("backup"), 0)

    def test_native_sqlite_route_change_is_not_reported_as_success(self):
        database = {"engine": "sqlite", "activation_id": None, "identity": "original-sqlite", "capability": DATABASE_CAPABILITY}
        changed = {**database, "identity": "other-sqlite"}
        with patch.object(self.agent, "maintenance", return_value={}), \
             patch.object(self.agent, "database_status", side_effect=[database, changed, database]):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "rolled_back")
        self.assertEqual(self.agent.running, "old")

    def test_restart_recovers_journal_written_before_container_mutation(self):
        original = self.submit_sync(target="v1.1.0")
        original["status"] = "applying"
        self.agent.save()
        restarted = FakeAgent(self.agent.root)
        restarted.running = "new"
        restarted.recover()
        self.assertEqual(restarted.running, "old")
        self.assertEqual(restarted.state["jobs"][-1]["status"], "rolled_back")
        self.assertIn("v1.1.0", restarted.state["failed_versions"])

    def test_restart_before_mutation_does_not_recreate_containers(self):
        with patch("updater.agent.threading.Thread"):
            self.agent.submit(target="v1.1.0")
        self.agent.recover()
        self.assertEqual(self.agent.state["jobs"][-1]["status"], "failed")
        self.assertFalse(any(op[0] == "replace" for op in self.agent.operations))

    def test_release_filter_etag_and_304_preserve_cached_versions(self):
        payload = [{"tag_name": "v1.9.0", "body": "notes"}, {"tag_name": "v1.10.0"},
                   {"tag_name": "v9.0.0", "prerelease": True}, {"tag_name": "v8.0.0", "draft": True},
                   {"tag_name": "../../bad"}, {"tag_name": "v2.0.0-rc.1"}, {"tag_name": "v0.5"}]
        response = io.BytesIO(json.dumps(payload).encode())
        response.headers = {"ETag": '"abc"'}
        with patch("updater.agent.urlopen", return_value=response):
            self.agent.check()
        self.assertEqual([r["version"] for r in self.agent.state["releases"]], ["v1.10.0", "v1.9.0", "v0.5"])
        with patch("updater.agent.urlopen", side_effect=HTTPError("url", 304, "cached", {}, None)) as fetch:
            self.agent.check()
        self.assertEqual(fetch.call_args.args[0].get_header("If-none-match"), '"abc"')
        self.assertEqual(self.agent.state["releases"][0]["version"], "v1.10.0")
        self.assertIsNone(self.agent.state["check_error"])

    def test_public_redirect_preserves_tag_and_derives_registry(self):
        response = io.BytesIO()
        response.geturl = lambda: 'https://github.com/SunnyBoy-y/LearnGraph/releases/tag/v1.2'
        with patch.dict(os.environ, {'LEARNGRAPH_UPDATE_GITHUB_TOKEN': ''}), patch('updater.agent.urlopen',
                side_effect=[HTTPError('url', 429, 'limit', {}, None), response]):
            self.agent.check()
        data = self.agent.snapshot()
        self.assertIsNone(data['check_error'])
        self.assertEqual(data['latest']['image'], 'ghcr.io/sunnyboy-y/learngraph:v1.2')
        self.assertTrue(data['has_update'])

    def test_pull_failure_before_backup_can_retry(self):
        def fail_pull(args, timeout=60):
            if args[0] == 'pull':
                raise UpdateError('pull failed', 503)
            return ''
        with patch.object(self.agent, 'command', side_effect=fail_pull):
            job = self.submit_sync(target='v1.1.0')
        self.assertEqual(job['status'], 'failed')
        self.assertNotIn('v1.1.0', self.agent.state['failed_versions'])
        self.assertNotIn(['backup'], self.agent.operations)
        self.assertEqual(self.agent.running, 'old')

    def test_missing_manifest_rechecked_even_after_304(self):
        with patch("updater.agent.urlopen", side_effect=HTTPError("url", 304, "unchanged", {}, None)):
            with patch.object(self.agent, "command", side_effect=UpdateError("missing", 404)):
                self.agent.check()
            self.assertTrue(self.agent.snapshot()["image_pending"])
            self.assertFalse(self.agent.snapshot()["has_update"])
            with self.assertRaises(UpdateError):
                self.agent.submit(target="v1.1.0")
            self.agent.check()
            self.assertTrue(self.agent.snapshot()["has_update"])
            self.assertFalse(self.agent.snapshot()["image_pending"])

    def test_manual_release_build_is_pinned_and_never_used_by_auto_install(self):
        revision = 'a' * 40
        image_id = 'sha256:' + 'b' * 64
        unchanged = HTTPError('url', 304, 'unchanged', {}, None)
        with patch('updater.agent.urlopen', side_effect=[unchanged, io.BytesIO(revision.encode())]), \
             patch.object(self.agent, 'command', side_effect=UpdateError('missing', 404)):
            self.agent.check()
        status = self.agent.snapshot()
        self.assertEqual(status['latest']['source_revision'], revision)
        self.assertFalse(status['has_update'])
        for other in [None, 'b' * 40, '../main']:
            with self.assertRaises(UpdateError):
                self.agent.submit(target='v1.1.0', source_revision=other)

        original = self.agent.image_info
        def inspect(image):
            info = original(image)
            if image == image_id:
                info['Config']['Labels']['org.opencontainers.image.revision'] = revision
            return info

        with patch.object(self.agent, 'release_revision', return_value=revision), \
             patch.object(self.agent, 'image_info', side_effect=inspect), \
             patch.object(self.agent, 'command', return_value=image_id) as command:
            job = self.submit_sync(target='v1.1.0', source_revision=revision)
        self.assertEqual(job['status'], 'succeeded', job)
        build = next(c.args[0] for c in command.call_args_list if c.args[0][0] == 'build')
        self.assertEqual(build[-1], 'https://github.com/SunnyBoy-y/LearnGraph.git#' + revision)
        self.assertIn('APP_VERSION=v1.1.0', build)
        self.assertNotIn(['backup'], self.agent.operations)

    def test_changed_release_tag_stops_before_build_or_backup(self):
        self.agent.state.update(pending_image='v1.1.0', source_revision='a' * 40)
        with patch.object(self.agent, 'release_revision', return_value='b' * 40):
            job = self.submit_sync(target='v1.1.0', source_revision='a' * 40)
        self.assertEqual(job['status'], 'failed')
        self.assertFalse(any(op[0] in ('build', 'backup', 'replace') for op in self.agent.operations))
        self.assertEqual(self.agent.state['failed_versions'], [])

    def test_rate_limit_preserves_cache_and_prevents_automatic_install(self):
        with patch("updater.agent.urlopen", side_effect=HTTPError("url", 403, "limit", {}, None)):
            self.agent.check()
        self.assertEqual(self.agent.state["releases"][0]["version"], "v1.1.0")
        self.assertIn("403", self.agent.state["check_error"])

    def test_configuration_drift_is_rejected(self):
        containers = self.agent.containers()
        for container in containers.values():
            container["Config"]["Labels"].update({"com.docker.compose.project.working_dir": str(self.agent.root),
                                                   "com.docker.compose.config-hash": "original"})
            container["State"] = {"Health": {"Status": "healthy"}}
        with patch.object(self.agent, "compose", return_value="app changed\npreview original\negress-proxy original"):
            with self.assertRaisesRegex(UpdateError, "Compose"):
                Agent.verify_configuration(self.agent, containers)

    def test_topology_discovery_excludes_stale_image_override(self):
        self.agent.override.write_text(json.dumps({"services": {"preview": {"image": "old"}}}))
        with patch.object(self.agent, "command", return_value="app\negress-proxy\nsandboxd") as command:
            self.assertEqual(Agent.services(self.agent), ("app", "egress-proxy"))
        self.assertNotIn(str(self.agent.override), command.call_args.args[0])

    def test_combined_topology_updates_without_recreating_preview(self):
        with patch.object(self.agent, "services", return_value=("app", "egress-proxy")), \
             patch.object(self.agent, "containers", return_value={
                 name: {"Image": "new", "Id": name, "State": {"Health": {"Status": "healthy"}}}
                 for name in ("app", "egress-proxy")
             }), patch.object(self.agent, "compose") as compose:
            Agent.replace(self.agent, {"app": "new", "egress-proxy": "new"})
        self.assertNotIn("preview", compose.call_args.args[0])
        self.assertEqual(set(json.loads(self.agent.override.read_text())["services"]), {"app", "egress-proxy"})

    def test_cross_topology_rollback_is_rejected_before_override_write(self):
        with patch.object(self.agent, "services", return_value=("app", "egress-proxy")):
            with self.assertRaisesRegex(UpdateError, "拓扑"):
                Agent.replace(self.agent, dict.fromkeys(SERVICES, "old"))
        self.assertFalse(self.agent.override.exists())

    def test_combined_upgrade_requires_capable_image_before_backup(self):
        self.agent.target_topology = None
        with patch.object(self.agent, "services", return_value=("app", "egress-proxy")):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "failed")
        self.assertIn("合并预览", job["error"])
        self.assertNotIn(["backup"], self.agent.operations)

    def test_combined_upgrade_pins_only_two_business_roles(self):
        with patch.object(self.agent, "services", return_value=("app", "egress-proxy")):
            job = self.submit_sync(target="v1.1.0")
        self.assertEqual(job["status"], "succeeded")
        self.assertEqual(set(job["target_images"]), {"app", "egress-proxy"})

    def test_missing_local_running_image_is_reported_before_upgrade(self):
        with patch.object(self.agent, 'compose', return_value='container-id'), \
             patch.object(self.agent, 'command', return_value=json.dumps([{'Image':'missing', 'Config':{'Labels':{}}}])), \
             patch.object(self.agent, 'image_info', side_effect=UpdateError('No such image')):
            with self.assertRaisesRegex(UpdateError, '无法保证回滚'):
                Agent.current(self.agent)

    def test_process_lock_prevents_two_agents_and_releases_on_exit(self):
        path = self.agent.state_dir / 'lock'
        with process_lock(path):
            with self.assertRaises((SystemExit, OSError)):
                with process_lock(path):
                    self.fail('Second updater obtained the lock')
        with process_lock(path):
            pass

    def test_scheduler_installs_only_when_enabled_and_not_previously_failed(self):
        for enabled, failed, expected in [(False, False, 0), (True, False, 1), (True, True, 0)]:
            self.agent.state['auto_install'] = enabled
            self.agent.state['failed_versions'] = ['v1.1.0'] if failed else []
            stop = Mock()
            stop.is_set.side_effect = [False, True]
            with patch.object(self.agent, 'check'), patch.object(self.agent, 'submit') as submit:
                self.agent.poll(stop, 3600)
                self.assertEqual(submit.call_count, expected)

    def test_http_auth_origin_and_input_boundaries(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler(self.agent))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}"
        for headers, status in [({}, 401), ({"Authorization": "Bearer " + self.agent.token, "Origin": "https://evil.test"}, 403)]:
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(url + "/v1/status", headers=headers), timeout=5)
            self.assertEqual(error.exception.code, status)
        headers = {"Authorization": "Bearer " + self.agent.token, "Content-Type": "application/json"}
        invalid = Request(url + "/v1/jobs", data=b'{"version":"v1.1.0"}', headers=headers)
        with self.assertRaises(HTTPError) as error:
            urlopen(invalid, timeout=5)
        self.assertEqual(error.exception.code, 422)
        with urlopen(Request(url + "/v1/policy", data=b'{"auto_install":true}', headers=headers), timeout=5) as response:
            self.assertTrue(json.load(response)["auto_install"])

    def test_service_enabled_defaults_true_and_can_be_toggled(self):
        self.assertTrue(self.agent.snapshot()["enabled"])
        self.assertTrue(self.agent.snapshot()["service_enabled"])
        self.assertFalse(self.agent.snapshot()["auto_install"])
        res = self.agent.set_policy(service_enabled=False)
        self.assertFalse(res["service_enabled"])
        snap = self.agent.snapshot()
        self.assertFalse(snap["enabled"])
        self.assertFalse(snap["service_enabled"])
        self.assertTrue(snap["check_only"])
        with self.assertRaises(UpdateError):
            self.agent.submit(target="v1.1.0", request_id="a" * 16)
        self.agent.set_policy(service_enabled=True)
        self.assertTrue(self.agent.snapshot()["enabled"])

    def test_initial_update_env_respects_saved_admin_choice(self):
        for index, value in enumerate(('', 'true', 'false')):
            with self.subTest(value=value), patch.dict(os.environ, {'LEARNGRAPH_UPDATE_SERVICE_ENABLED': value}):
                root = Path(self.tmp.name) / str(index)
                first = FakeAgent(root)
                self.assertEqual(first.snapshot()['enabled'], value != 'false')
                self.assertFalse(first.snapshot()['auto_install'])
                first.set_policy(service_enabled=value == 'false')
                restarted = FakeAgent(root)
                self.assertEqual(restarted.snapshot()['enabled'], value == 'false')


if __name__ == "__main__":
    unittest.main()
