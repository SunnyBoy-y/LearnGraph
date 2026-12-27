"""Run the shell update control flow with isolated, in-process Docker stubs."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class ShellUpdateTests(unittest.TestCase):
    def run_update(self, scope="default", unhealthy=False):
        bash = (str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git/bin/bash.exe")
                if os.name == "nt" else shutil.which("bash"))
        self.assertTrue(bash and Path(bash).is_file(), "Bash is required for shell update checks")
        source = (Path(__file__).resolve().parents[2] / "scripts/docker-update.sh").read_text(encoding="utf-8")
        definitions, separator, _ = source.rpartition('\nmain "$@"')
        self.assertTrue(separator, "update script entry point was not found")
        harness = r'''
require_compose() { :; }
stack_running() { return 0; }
service_container() { printf '%s' owned-fixture-app; }
verify_image_compatibility() { :; }
scoped_exec() { printf '%s' '{"engine":"sqlite","identity":"fixture"}'; }
has_service() { return 1; }
docker() {
  case "$1 $2" in
    'image inspect') printf '%s' new-image ;;
    'inspect --format') printf '%s' old-image ;;
    compose*) printf '%s\n' APPLIED ;;
    *) printf '%s\n' 'unexpected Docker command' >&2; return 80 ;;
  esac
}
business_healthy() { [ "$TEST_UNHEALTHY" != 1 ]; }
rollback_business() { printf '%s\n' ROLLED_BACK; }
curl() { return 0; }
sleep() { :; }
current_version() { printf '%s' v1.1.0; }
release_update_reservation() { printf '%s\n' RELEASED; }
do_backup() { printf '%s\n' "BACKUP:$1"; }
UPDATE_TIMEOUT=5
if [ "$1" = default ]; then do_update learngraph:local; else do_update learngraph:local "$1"; fi
'''
        with tempfile.TemporaryDirectory(prefix="lg-shell-update-") as directory:
            script = Path(directory) / "scripts/update.sh"
            script.parent.mkdir()
            script.write_text(definitions + harness, encoding="utf-8", newline="\n")
            result = subprocess.run(
                [bash, script.as_posix(), scope], cwd=directory,
                env={**os.environ, "TEST_UNHEALTHY": "1" if unhealthy else "0"},
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
            )
            self.assertFalse((Path(directory) / "backups").exists())
        return result

    def test_normal_update_creates_no_database_or_volume_backup(self):
        result = self.run_update()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("APPLIED", result.stdout)
        self.assertIn("RELEASED", result.stdout)
        self.assertNotIn("BACKUP:", result.stdout)

    def test_explicit_backup_scopes_are_preserved(self):
        for scope in ("database", "full"):
            with self.subTest(scope=scope):
                result = self.run_update(scope)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("BACKUP:" + scope, result.stdout)

    def test_unhealthy_update_rolls_back_without_a_database_copy(self):
        result = self.run_update(unhealthy=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ROLLED_BACK", result.stdout)
        self.assertIn("RELEASED", result.stdout)
        self.assertNotIn("BACKUP:", result.stdout)


if __name__ == "__main__":
    unittest.main()
