"""Known local tool configs, available only to the authenticated native owner."""
import os
from pathlib import Path
from types import SimpleNamespace as NS

from app.core.errors import AppError
from app.services import desktop_shell
from app.services.provider_config_sources import NativeConfigSource


def local_sources(service) -> list[dict]:
    runtime = NS(settings=service.settings, workspace_id=service.workspace_id, actor_id=service.actor_id,
                 extensions=NS(db=service.db, principal=NS(session_id=getattr(service, '_native_session_id', None))))
    if not desktop_shell.enabled(runtime):
        raise AppError(403, 'native_config_unavailable', '只有已登录的桌面工作区可以读取本机模型配置')
    home = Path.home()
    codex_root = Path(os.environ.get('CODEX_HOME') or home / '.codex').expanduser()
    if not codex_root.is_absolute():
        codex_root = home / '.codex'
    codex = NativeConfigSource(codex_root, id='native-codex', label='本机 Codex', kind='codex',
                              path='config.toml' if (codex_root / 'config.toml').is_file() else 'auth.json')
    if codex['path'] == 'config.toml' and (codex_root / 'auth.json').is_file():
        codex['auth_path'] = 'auth.json'
    switch_root = home / '.cc-switch'
    switch = NativeConfigSource(switch_root, id='native-ccswitch', label='本机 CC Switch', kind='ccswitch',
                                path='cc-switch.db' if (switch_root / 'cc-switch.db').is_file() else 'config.json')
    return [codex, switch]
