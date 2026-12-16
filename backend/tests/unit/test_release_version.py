from pathlib import Path
import re

import pytest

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
    assert 'APP_VERSION: ${LEARNGRAPH_APP_VERSION:-' + expected + '}' in compose


def test_environment_cannot_silently_spoof_the_packaged_version():
    with pytest.raises(ValueError, match="packaged VERSION"):
        Settings(_env_file=None, app_version="v999.0")
