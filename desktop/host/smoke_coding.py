"""Exercise shipped Python, native editing and project pip installation together."""
from datetime import timedelta
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
from zipfile import ZipFile
import os


def run(bundle: Path):
    sys.path.insert(0, str(bundle))
    with tempfile.TemporaryDirectory(prefix='LearnGraphCoding-') as temporary:
        profile = Path(temporary)
        os.environ.update(LEARNGRAPH_DATABASE_URL='sqlite:///' + (profile / 'unused.db').as_posix(),
            LEARNGRAPH_DEPLOYMENT_PROFILE='personal_desktop', LEARNGRAPH_STORAGE_ROOT=str(profile / 'storage'))
        from sqlalchemy import create_engine
        from sqlalchemy.orm import Session
        from app.core.config import Settings
        from app.domain.models import Base, AuthSession, ChatSession, Workspace, utc_now
        from app.services import desktop_shell
        from app.services.agent_runtime import AgentToolRuntime

        settings = Settings(_env_file=None, deployment_profile='personal_desktop', storage_root=profile / 'storage')
        desktop_shell.register_login('coding-smoke', profile)
        assert not hasattr(desktop_shell, '_native_prompt'), 'Desktop approval dialog must be removed'

        def unexpected_approval_helper(*args, **kwargs):
            raise AssertionError('Desktop coding must execute without an approval helper')

        desktop_shell.subprocess.run = unexpected_approval_helper
        engine = create_engine('sqlite:///:memory:')
        Base.metadata.create_all(engine)
        try:
            with Session(engine, expire_on_commit=False) as db:
                db.add_all([Workspace(id='admin-workspace', name='Coding smoke', owner_user_id='bootstrap-admin'),
                    AuthSession(id='coding-smoke', tenant_id='smoke', user_id='bootstrap-admin',
                        token_hash='isolated-smoke', expires_at=utc_now() + timedelta(days=1)),
                    ChatSession(id='coding-chat', workspace_id='admin-workspace', title='Coding smoke')])
                db.commit()
                runtime = AgentToolRuntime(workspace_id='admin-workspace', actor_id='bootstrap-admin',
                    extensions=SimpleNamespace(db=db, principal=SimpleNamespace(session_id='coding-smoke')),
                    settings=settings, sandbox=None, search_provider=None, sandbox_authorized=False)

                def call(name, arguments):
                    text, meta, _ = runtime.execute({'id': name, 'function': {'name': name, 'arguments': json.dumps(arguments)}},
                        allowed_domains=[], chat_session_id='coding-chat', source_message_id='coding-turn', disclosed_tool_names={name})
                    value = json.loads(text)
                    assert 'error' not in value, value
                    return value

                created = call('desktop_write_file', {'path': 'main.py', 'content': 'import coding_fixture\nprint(coding_fixture.VALUE + "-before")\n'})
                call('desktop_edit_file', {'path': 'main.py', 'old_text': '-before', 'new_text': '-after',
                    'expected_sha256': created['sha256']})
                root = profile / 'terminal-workspace'
                wheel_name = 'coding_fixture-1.0.0-py3-none-any.whl'
                with ZipFile(root / wheel_name, 'w') as wheel:
                    wheel.writestr('coding_fixture.py', 'VALUE="packaged-pip-installed"\n')
                    info = 'coding_fixture-1.0.0.dist-info/'
                    wheel.writestr(info + 'METADATA', 'Metadata-Version: 2.1\nName: coding-fixture\nVersion: 1.0.0\n')
                    wheel.writestr(info + 'WHEEL', 'Wheel-Version: 1.0\nGenerator: LearnGraph\nRoot-Is-Purelib: true\nTag: py3-none-any\n')
                    wheel.writestr(info + 'RECORD', '')
                command = 'python -m venv .venv && .venv\\Scripts\\python.exe -m pip install --no-index --no-deps --disable-pip-version-check ' + wheel_name + ' && .venv\\Scripts\\python.exe main.py'
                started = call('desktop_run_command', {'command': command, 'shell': 'cmd'})
                deadline = time.monotonic() + 60
                while True:
                    result = call('desktop_get_command', {'process_id': started['process_id']})
                    if not result['running']:
                        break
                    assert time.monotonic() < deadline, result
                    time.sleep(.1)
                assert result['exit_code'] == 0 and 'packaged-pip-installed-after' in result['output'], result
                print('PASS: shipped Python creates a project venv, pip installs a wheel, and hash-edited code executes through native command tools.')
        finally:
            desktop_shell.shutdown()
            engine.dispose()


if __name__ == '__main__':
    run(Path(sys.argv[1]).resolve())
