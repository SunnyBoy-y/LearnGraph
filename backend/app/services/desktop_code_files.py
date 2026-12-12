"""Project-local code editing for the registered desktop Agent."""
from app.core.errors import AppError
from app.services import desktop_file_io, desktop_files, desktop_shell

WRITE = 'desktop_write_file'
EDIT = 'desktop_edit_file'
TOOL_NAMES = frozenset({WRITE, EDIT})


def definitions():
    text = {'type': 'string', 'maxLength': 262144}
    path = {'type': 'string', 'minLength': 1, 'maxLength': 1024}
    digest = {'type': 'string', 'pattern': '^[a-f0-9]{64}$'}
    specs = [
        (WRITE, 'Create or replace one UTF-8 source/configuration file inside the Windows project. '
         'Creates missing parent folders. Before replacing an existing file, read it with desktop_read_file '
         'and supply its sha256 as expected_sha256. Returns the saved hash. Use native shell tools for binary files.',
         {'path': path, 'content': text, 'expected_sha256': digest}, ['path', 'content']),
        (EDIT, 'Precisely replace one unique text span in an existing UTF-8 code file. '
         'Read the file first and provide its sha256. Preserves UTF-8 BOM and existing line endings. '
         'If the file changed or the target is ambiguous, read again before editing.',
         {'path': path, 'old_text': {**text, 'minLength': 1}, 'new_text': text, 'expected_sha256': digest},
         ['path', 'old_text', 'new_text', 'expected_sha256']),
    ]
    return [{'type': 'function', 'function': {'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties, 'required': required, 'additionalProperties': False}}}
        for name, description, properties, required in specs]


def execute(runtime, name, arguments, *, session_id, turn_id):
    if not turn_id or not desktop_shell.enabled(runtime):
        return runtime._failure('native_code_unavailable', 'An active desktop owner and user turn are required')
    runtime._require_workspace_session(session_id)
    from jsonschema import Draft202012Validator
    schema = next(item['function']['parameters'] for item in definitions() if item['function']['name'] == name)
    if not isinstance(arguments, dict) or not Draft202012Validator(schema).is_valid(arguments):
        return runtime._failure('native_code_invalid', 'Provide a project-relative path and valid code edit arguments')
    root, scope = desktop_files.root_for(runtime, session_id, verify=False)
    path = desktop_file_io.normalize(arguments['path'])
    try:
        result, _ = desktop_file_io.code_request({
            **arguments, 'path': path, 'action': 'write' if name == WRITE else 'edit',
            'root': str(root), 'require_root': scope != 'terminal-workspace',
        })
        if desktop_files.root_for(runtime, session_id, verify=False) != (root, scope):
            raise AppError(409, 'native_workspace_changed', 'The selected project changed during editing')
        runtime.audit.record(actor_id=runtime.actor_id, action='desktop.code_edit', resource_type='chat_session',
            resource_id=session_id, details={'path': path, 'sha256': result['sha256']})
        runtime.extensions.db.commit()
        return runtime._success(result, {'tool': name, 'platform': 'windows_native'}, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
