"""Check installer inputs and preservation of existing deployment state."""
import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from updater.install import host_name, prepare


class InstallerTests(unittest.TestCase):
    def test_host_validation(self):
        for value in ("192.168.1.20", "nas.local", "127.0.0.1"):
            self.assertEqual(host_name(value), value)
        self.assertEqual(host_name("2001:db8::1"), "[2001:db8::1]")
        for value in ("https://nas.local", "0.0.0.0", "nas\nBAD=value", "nas/$HOME"):
            with self.assertRaises(argparse.ArgumentTypeError):
                host_name(value)

    def test_new_install_and_identical_retry(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            bundle = root / "bundle"
            bundle.mkdir()
            (bundle / "VERSION").write_text("v0.8.5\n")
            (bundle / "docker-compose.yml").write_text('{"services": {}}\n')
            target = root / "NAS deployment"
            options = dict(host="192.168.1.20", port=18000, preview_port=18001, project="learngraph")
            self.assertTrue(prepare(target, bundle, **options))
            self.assertFalse(prepare(target, bundle, **options))
            values = {line.split("=", 1)[0]: json.loads(line.split("=", 1)[1])
                      for line in (target / ".env").read_text().splitlines()}
            self.assertEqual(values["LG_DEPLOY_DIR"], target.resolve().as_posix())
            self.assertEqual(values["LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN"], "http://192.168.1.20:18001")
            self.assertEqual(json.loads(values["LEARNGRAPH_CORS_ORIGINS"]), ["http://192.168.1.20:18000"])
            (target / "VERSION").write_text("operator's existing version")
            with self.assertRaises(RuntimeError):
                prepare(target, bundle, **options)
            self.assertEqual((target / "VERSION").read_text(), "operator's existing version")


if __name__ == "__main__":
    unittest.main()
