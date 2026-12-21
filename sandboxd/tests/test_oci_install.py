import json

from sandboxd.runtime.oci import OciRuntimeBackend
from tests.conftest import make_config


def test_install_and_replace_runtime_bundle(tmp_path, monkeypatch):
    monkeypatch.setenv("SANDBOXD_RUNTIME_ROOT", str(tmp_path / "managed"))
    runtime = OciRuntimeBackend(make_config(tmp_path))
    for version in ("a", "b"):
        source = tmp_path / version
        (source / "rootfs").mkdir(parents=True)
        (source / "rootfs" / version).touch()
        (source / "config.json").write_text("{}")
        digest = "sha256:" + version * 64
        (source / "manifest.json").write_text(json.dumps({"runtime_digest": digest}))
        assert runtime.install_runtime(str(source)) == (digest, {})
        assert runtime.artifact_present(digest)
        assert [p.name for p in (runtime.runtime_dir / "rootfs").iterdir()] == [version]
        assert not (runtime.runtime_dir / "rootfs.old").exists()
