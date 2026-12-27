import importlib.util
import json
import os
from pathlib import Path
import subprocess
import time

import pytest

source = Path(__file__).resolve().parents[3] / 'scripts' / 'cleanup_build_artifacts.py'
spec = importlib.util.spec_from_file_location('build_artifact_cleanup', source)
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)


@pytest.fixture
def workspace(tmp_path):
    subprocess.run(['git', 'init', '--quiet', str(tmp_path)], check=True)
    (tmp_path / 'desktop' / 'build').mkdir(parents=True)
    return tmp_path


def bundle(workspace, name='old-ui', days_old=20):
    root = workspace / 'desktop' / 'build' / name
    root.mkdir()
    (root / 'index.html').write_text('<script type="module" src="/assets/index-abcdef12.js"></script>')
    (root / 'ui-input-events.json').write_text('{"evidence":"retained"}')
    for part in cleanup.PAYLOADS:
        (root / part).mkdir()
        (root / part / 'generated.js').write_text('generated output ' + part)
    (root / 'previews').mkdir()
    (root / 'previews' / 'acceptance.html').write_text('preserve original QA metadata')
    stamp = time.time() - days_old * 86_400
    for entry in [*root.rglob('*'), root]:
        os.utime(entry, (stamp, stamp))
    return root


def test_only_old_generated_bundles_are_planned(workspace):
    bundle(workspace)
    bundle(workspace, 'recent-ui', days_old=1)
    for name in ['release-ui', 'before-ui', 'example-ui-source', 'example-ui-evidence', 'native-x86']:
        bundle(workspace, name)
    plan = cleanup.plan_workspace(workspace, processes=[])
    assert [item['name'] for item in plan['candidates']] == ['old-ui']
    assert len(plan['preserved']) == 6


def test_apply_removes_only_payload_and_retains_qa_metadata(workspace):
    root = bundle(workspace)
    plan = cleanup.plan_workspace(workspace, processes=[])
    result = cleanup.apply_plan(plan, workspace, processes=[])
    assert result['removed'] == ['old-ui']
    assert result['logical_bytes_removed'] > 0 and result['files_removed'] == 3
    metadata = Path(result['metadata_archives'][0]['path'])
    assert not root.exists()
    assert all(not (metadata / part).exists() for part in cleanup.PAYLOADS)
    assert (metadata / 'index.html').is_file()
    assert json.loads((metadata / 'ui-input-events.json').read_text()) == {'evidence': 'retained'}
    assert (metadata / 'previews' / 'acceptance.html').is_file()
    assert (metadata / 'BUILD_ARTIFACTS_CLEANED.json').is_file()


def test_a_change_after_planning_prevents_deletion(workspace):
    root = bundle(workspace)
    plan = cleanup.plan_workspace(workspace, processes=[])
    (root / 'assets' / 'generated.js').write_text('new build still in progress')
    result = cleanup.apply_plan(plan, workspace, processes=[])
    assert result['removed'] == []
    assert (root / 'assets' / 'generated.js').is_file()


@pytest.mark.parametrize('reference', ['direct', 'ambiguous'])
def test_active_or_unverified_preview_servers_are_preserved(workspace, reference):
    root = bundle(workspace)
    command = f'node preview.js --root "{root}"' if reference == 'direct' else 'node vite --host 127.0.0.1'
    assert cleanup.plan_workspace(workspace, processes=[command])['candidates'] == []


def test_tracked_files_and_source_directories_are_preserved(workspace):
    tracked = bundle(workspace, 'tracked-ui')
    subprocess.run(['git', '-C', str(workspace), 'add', '--force',
                    str((tracked / 'assets' / 'generated.js').relative_to(workspace))], check=True)
    source_bundle = bundle(workspace, 'source-containing-ui')
    (source_bundle / 'src').mkdir()
    assert cleanup.plan_workspace(workspace, processes=[])['candidates'] == []


def test_tampered_path_cannot_escape_the_build_root(workspace):
    bundle(workspace)
    plan = cleanup.plan_workspace(workspace, processes=[])
    plan['candidates'][0]['name'] = '../../outside-ui'
    with pytest.raises(ValueError, match='immediate build children'):
        cleanup.apply_plan(plan, workspace, processes=[])


def test_linked_payload_is_never_followed(workspace, monkeypatch):
    root = bundle(workspace)
    original = cleanup._link
    monkeypatch.setattr(cleanup, '_link', lambda path: path == root / 'assets' or original(path))
    assert cleanup.plan_workspace(workspace, processes=[])['candidates'] == []
    assert (root / 'assets' / 'generated.js').is_file()


def test_failed_staging_rolls_back_before_deleting_anything(workspace, monkeypatch):
    root = bundle(workspace)
    plan = cleanup.plan_workspace(workspace, processes=[])
    rename = Path.rename

    def fail_on_second_payload(path, target):
        if path == root / 'code-trainer':
            raise PermissionError('simulated active build handle')
        return rename(path, target)

    monkeypatch.setattr(Path, 'rename', fail_on_second_payload)
    with pytest.raises(PermissionError, match='active build handle'):
        cleanup.apply_plan(plan, workspace, processes=[])
    assert all((root / part / 'generated.js').is_file() for part in cleanup.PAYLOADS)
    assert not (root / 'BUILD_ARTIFACTS_CLEANED.json').exists()
