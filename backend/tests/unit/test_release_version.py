from pathlib import Path
import re

import pytest

from app.core import config
from app.core import version as release_version
from app.core.config import Settings
from app.core.version import application_version


def test_source_application_version_matches_release_file_verbatim():
    expected = (Path(__file__).resolve().parents[3] / "VERSION").read_text().strip()
    assert application_version() == expected
    assert Settings(_env_file=None).app_version == expected


def test_default_docker_build_matches_the_release_without_environment_overrides():
    root = Path(__file__).resolve().parents[3]
    expected = (root / 'VERSION').read_text().strip()
    dockerfile = (root / 'Dockerfile').read_text(encoding='utf-8')
    defaults = re.findall(r'^ARG APP_VERSION=(\S+)$', dockerfile, re.MULTILINE)
    assert defaults and all(value == expected for value in defaults)
    compose = (root / 'docker-compose.yml').read_text(encoding='utf-8')
    # Ordinary source builds must not inherit an old release identity from .env.
    assert 'APP_VERSION: ${LEARNGRAPH_APP_VERSION' not in compose


def test_environment_cannot_silently_spoof_the_packaged_version():
    assert Settings(_env_file=None, app_version="v999.0").app_version == application_version()


@pytest.mark.parametrize("inherited,packaged", [("v0.8.5", "v0.8.6"), ("v0.8.6", "v0.8.5")])
def test_upgrade_and_rollback_recover_from_inherited_version(monkeypatch, caplog, inherited, packaged):
    monkeypatch.setenv("LEARNGRAPH_APP_VERSION", inherited)
    monkeypatch.setattr(config, "application_version", lambda: packaged)
    settings = Settings(_env_file=None)
    assert settings.app_version == packaged
    assert settings.model_dump()["app_version"] == packaged
    assert "LEARNGRAPH_APP_VERSION" in caplog.text
    assert packaged in caplog.text


def test_restored_old_version_does_not_block_startup_or_rewrite_operator_files(monkeypatch, tmp_path):
    monkeypatch.delenv("LEARNGRAPH_APP_VERSION", raising=False)
    # This case checks operator files, independently of a developer/SDK env.
    monkeypatch.delenv("LEARNGRAPH_MAX_UPLOAD_BYTES", raising=False)
    env_file = tmp_path / ".env"
    restored = tmp_path / "restored.env"
    env_file.write_text("LEARNGRAPH_APP_VERSION=v0.8.4\n", encoding="utf-8")
    restored.write_text("LEARNGRAPH_APP_VERSION=v0.8.5\nLEARNGRAPH_MAX_UPLOAD_BYTES=12345678\n", encoding="utf-8")
    original = [p.read_bytes() for p in (env_file, restored)]
    settings = Settings(_env_file=(env_file, restored))
    assert settings.app_version == application_version()
    assert settings.max_upload_bytes == 12345678
    assert [p.read_bytes() for p in (env_file, restored)] == original


def test_development_version_override_is_preserved(monkeypatch):
    monkeypatch.setattr(config, "application_version", lambda: "dev")
    assert Settings(_env_file=None, app_version="local-build").app_version == "local-build"


def test_corrupt_packaged_version_is_not_hidden_by_environment_repair(monkeypatch, tmp_path):
    monkeypatch.setattr(release_version, "__file__", str(tmp_path / "app/core/version.py"))
    (tmp_path / "VERSION").write_text("broken-release", encoding="utf-8")
    with pytest.raises(ValueError, match="VERSION must match"):
        Settings(_env_file=None, app_version="v0.8.5")
