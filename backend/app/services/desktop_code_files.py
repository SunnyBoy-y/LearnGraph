"""Project-local code editing for the registered desktop Agent."""
from app.core.errors import AppError
from app.services import desktop_file_io, desktop_files, desktop_platform, desktop_shell

WRITE = 'desktop_write_file'
EDIT = 'desktop_edit_file'
PATCH = 'desktop_apply_patch'
GREP = 'desktop_grep'
GLOB = 'desktop_glob'
ACTIONS = {WRITE: 'write', EDIT: 'edit', PATCH: 'patch', GREP: 'grep', GLOB: 'glob'}
TOOL_NAMES = frozenset(ACTIONS)


def definitions():
    text = {'type': 'string', 'maxLength': 262144}
    path = {'type': 'string', 'minLength': 1, 'maxLength': 1024}
    digest = {'type': 'string', 'pattern': '^[a-f0-9]{64}$'}
    search = {'path': path, 'glob': {'type': 'string', 'minLength': 1, 'maxLength': 256},
              'offset': {'type': 'integer', 'minimum': 0, 'maximum': 1000000},
              'max_matches': {'type': 'integer', 'minimum': 1, 'maximum': 50}}
    edit = {'type': 'object', 'properties': {'old_text': {**text, 'minLength': 1}, 'new_text': text,
            'start_line': {'type': 'integer', 'minimum': 1, 'maximum': 1048576,
                           'description': 'Optional 1-based line where the match starts, after preceding edits.'}},
            'required': ['old_text', 'new_text'], 'additionalProperties': False}
    patch_file = {'type': 'object', 'properties': {'path': path, 'expected_sha256': digest,
                  'edits': {'type': 'array', 'minItems': 1, 'maxItems': 32, 'items': edit}},
                  'required': ['path', 'expected_sha256', 'edits'], 'additionalProperties': False}
    specs = [
        (GLOB, 'Find project file paths by glob, including untracked files. Skips hidden, build and dependency trees. '
         'Use offset=next_offset for another page; narrow path if scan_truncated.', search, ['glob']),
        (GREP, 'Search desktop project UTF-8 source files (up to 2 MiB each) by literal or regex, recursively. '
         'Optional directory or single file path, glob, context_lines and offset=next_offset. Skips hidden/build/dependencies.',
         {**search, 'pattern': {'type': 'string', 'minLength': 1, 'maxLength': 512},
          'regex': {'type': 'boolean'}, 'case_sensitive': {'type': 'boolean'},
          'exclude_generated': {'type': 'boolean', 'description': 'Skip common lockfiles, minified JS/CSS and maps.'},
          'max_line_length': {'type': 'integer', 'minimum': 64, 'maximum': 500},
          'max_chars': {'type': 'integer', 'minimum': 4096, 'maximum': 32000,
                        'description': 'Character budget for matched paths, text and context in a page. Default 12000.'},
          'context_lines': {'type': 'integer', 'minimum': 0, 'maximum': 3}}, ['pattern']),
        (PATCH, 'Apply ordered unique replacements to existing UTF-8 files (1 MiB each). Read hashes first. '
         'All files checked before writes. dry_run=true previews a bounded diff; rollback on write errors is best effort.',
         {'files': {'type': 'array', 'minItems': 1, 'maxItems': 12, 'items': patch_file},
          'dry_run': {'type': 'boolean'}}, ['files']),
        (WRITE, 'Create or replace one UTF-8 source/configuration file inside the desktop project. '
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
    try:
        if any(type(arguments[k]) is not int for k in ('offset', 'max_matches', 'context_lines', 'max_line_length', 'max_chars') if k in arguments):
            raise AppError(422, 'native_code_invalid', 'Expected integer search options')
        path = desktop_file_io.normalize(arguments.get('path', ''), allow_root=name in (GREP, GLOB, PATCH))
        from app.core.database import release_idle_connection
        release_idle_connection(runtime.extensions.db)
        result, _ = desktop_file_io.code_request({
            **arguments, 'path': path, 'action': ACTIONS[name],
            'root': str(root), 'require_root': scope != 'terminal-workspace',
        })
        if desktop_files.root_for(runtime, session_id, verify=False) != (root, scope):
            raise AppError(409, 'native_workspace_changed', 'The selected project changed during editing')
        if name in (GREP, GLOB) or arguments.get('dry_run'):
            return runtime._success(result, {'tool': name, 'platform': desktop_platform.runtime_mode()}, [])
        for row in result['files'] if name == PATCH else [result]:
            runtime.audit.record(actor_id=runtime.actor_id, action='desktop.code_edit', resource_type='chat_session',
                resource_id=session_id, details={'path': row['path'], 'sha256': row['sha256']})
        runtime.extensions.db.commit()
        return runtime._success(result, {'tool': name, 'platform': desktop_platform.runtime_mode()}, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
