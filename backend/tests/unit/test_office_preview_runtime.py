from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.core.config import Settings
from app.providers.ports.sandbox import SandboxExecResult
from app.providers.remote.sandbox import SandboxBackendError, SandboxBackendUnavailable
from app.services import sandbox


@pytest.mark.parametrize("stderr,exit_code,expected", [
    (b"runner.py: error: argument --task: invalid choice: 'office_pdf_preview'", 2, SandboxBackendUnavailable),
    (b"FileNotFoundError: [Errno 2] No such file or directory: '/usr/bin/libreoffice'", 1, SandboxBackendUnavailable),
    (b"ValueError: Office preview conversion failed; the file may be encrypted or invalid", 1, SandboxBackendError),
    (b"", 0, None),
])
def test_office_preview_runtime_failure_classification_and_cleanup(tmp_path, monkeypatch, stderr, exit_code, expected):
    settings = Settings(_env_file=None, sandbox_workspace_root=str(tmp_path))
    handle = object()
    backend = Mock()
    backend.probe.return_value = SimpleNamespace(available=True, capabilities=("office_pdf_preview",))
    backend.create.return_value = handle
    backend.exec_fixed.return_value = SandboxExecResult(
        exit_code=exit_code, stdout=b"", stderr=stderr,
        timed_out=False, latency_ms=1, truncated=False,
    )
    backend.read.return_value = b"%PDF-1.4\npreview"
    service = object.__new__(sandbox.SandboxTaskService)
    service.settings, service.backend = settings, backend
    service.actor_id = "preview-owner"
    service.storage = Mock()
    service.storage.read_bytes.return_value = b"source"
    monkeypatch.setattr(sandbox, "_initialize_workspace", lambda *args: "preview-test")
    monkeypatch.setattr(sandbox, "resolve_sandbox_image", lambda *args: "test-image")
    file = SimpleNamespace(original_name="slides.pptx", object_key="slides")

    if expected is None:
        assert service.office_pdf_preview(file).startswith(b"%PDF-")
    else:
        with pytest.raises(expected) as error:
            service.office_pdf_preview(file)
        assert type(error.value) is expected
        backend.read.assert_not_called()
    backend.delete.assert_called_once_with(handle)
