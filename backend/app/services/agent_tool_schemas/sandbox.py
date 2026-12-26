from typing import Any


def agent_tool_definitions() -> list[dict[str, Any]]:
    """OpenAI-compatible function schemas for the Chat agent dispatcher.

    ``chat_session_id`` is server supplied by ``execute_agent_tool`` and
    cannot be selected by the model.  Tool callers should persist and pass
    back the returned ``sandbox_session_id`` to maintain one workspace.
    """

    session_property = {
        "type": "string",
        "description": (
            "OMIT this field on the first call: the workspace session is created or "
            "reused automatically and every sandbox tool result returns its "
            "sandbox_session_id. On later calls pass back exactly that returned ID. "
            "Never send an empty string or an invented value such as 'new'."
        ),
    }
    return [
        {
            "type": "function", "function": {
                "name": "sandbox_read_result",
                "description": "Read or search an earlier tool result in this chat. Reuse its result_ref. Omit field to inspect the whole result, choose one of its available_fields, or use a JSON Pointer such as /tasks/0/result. stdout/stderr exist only on command results. Reuse next_cursor exactly; never invent a numeric offset.",
                "parameters": {"type": "object", "properties": {
                    "result_ref": {"type": "string"}, "field": {"type": "string"},
                    "cursor": {"type": "string"}, "pattern": {"type": "string", "description": "Optional literal text to find."},
                    "max_chars": {"type": "integer", "minimum": 1, "maximum": 16000, "default": 16000},
                }, "required": ["result_ref"], "additionalProperties": False},
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_env_info",
                "description": "Return the declared safe sandbox runtime, browser path, installed toolchain and current resource limits. This does not execute an arbitrary command.",
                "parameters": {
                    "type": "object",
                    "properties": {"sandbox_session_id": session_property},
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_video_info",
                "description": "Inspect a video registered under inputs/ without loading its bytes into the model context. Use this first for duration, streams, resolution, codecs, and size before deciding whether ffmpeg extraction or a semantic video-analysis tool is needed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Registered inputs/ video path."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_write_file",
                "description": "Write UTF-8 source or data into the isolated Agent workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Relative workspace path."},
                        "content": {"type": "string", "description": "Complete UTF-8 file content. Use sandbox_append_file for later chunks and sandbox_edit_file for a unique local change."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path", "content"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_append_file",
                "description": "Append a UTF-8 chunk to a workspace file. Optionally provide the SHA-256 returned by sandbox_read_file to detect concurrent changes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"},
                        "expected_sha256": {"type": "string", "pattern": "^[0-9a-f]{64}$", "description": "Optional SHA-256 hash of the expected file version; omit to automatically use the version observed by the last sandbox_read_file."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path", "content"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_edit_file",
                "description": "Atomically replace one unique UTF-8 string in a workspace file. Read the file first; the runtime automatically supplies the last observed version. You may optionally pass expected_sha256 explicitly. Set replace_all=true only when the same change must be applied to every occurrence (capped at 100 replacements).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "old_string": {"type": "string"},
                        "new_string": {"type": "string"},
                        "expected_sha256": {"type": "string", "pattern": "^[0-9a-f]{64}$", "description": "Optional SHA-256 hash of the expected file version; omit to automatically use the version observed by the last sandbox_read_file."},
                        "replace_all": {"type": "boolean", "description": "Replace every occurrence instead of requiring exactly one match (safety cap 100)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path", "old_string", "new_string"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_read_file",
                "strict": False,
                "description": "Read UTF-8 files from the isolated Agent workspace. Provide exactly one of path (one file), paths (several files), or items (several files or ranges with per-item options). Use the top-level cursor only with path. Use start_line/end_line for a 1-based inclusive line range, and max_chars to bound the returned text per file. The response reports total_lines/total_bytes for paging. Reads and searches see live files changed by sandbox_exec.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "items": {"type": "array", "minItems": 1, "maxItems": 16, "description": "Read multiple paths or ranges in one call, each with its own line range/cursor.", "items": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer", "minimum": 1}, "end_line": {"type": "integer", "minimum": 1}, "cursor": {"type": "string"}, "max_chars": {"type": "integer", "minimum": 1}}, "required": ["path"], "additionalProperties": False}},
                        "max_total_chars": {"type": "integer", "minimum": 256, "maximum": 64000, "default": 16000, "description": "Total text budget across a batch; each file retains its continuation cursor."},
                        "path": {"type": "string", "minLength": 1, "maxLength": 255, "description": "Single file. Do not combine with paths or items."},
                        "cursor": {"type": "string", "minLength": 1, "maxLength": 2048, "description": "Continue a single path using its next_cursor. For items, set each cursor within its item."},
                        "paths": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 255}, "minItems": 1, "maxItems": 16, "uniqueItems": True, "description": "Batch read. Do not combine with path or items."},
                        "start_line": {"type": "integer", "minimum": 1, "description": "First line to return (1-based)."},
                        "end_line": {"type": "integer", "minimum": 1, "description": "Last line to return (inclusive); values beyond the file are clamped."},
                        "max_chars": {"type": "integer", "minimum": 1, "maximum": 1048576, "default": 16384, "description": "Character limit per page. Continue truncated reads with next_cursor."},
                        "sandbox_session_id": session_property,
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_list_files",
                "description": "List regular files in the isolated Agent workspace. Pass pattern (glob, e.g. work/**/*.py) to filter and max_results to bound the response.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "Optional glob filter over workspace paths."},
                        "max_results": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Optional result cap (default 200)."},
                        "sandbox_session_id": session_property,
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_grep",
                "description": "Search workspace file contents with a regular expression and return matching lines with optional context. Set include_content=true to also get a per-file hit snippet so you can judge a match without a follow-up read_file call. Use this instead of sandbox_exec for locating symbols, error strings, or patterns before editing — it runs host-side without starting a container command. Searches the active session workspace (chat attachments, files written by sandbox tools, and live files created or modified by sandbox_exec inside the container).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "Regular expression to search for."},
                        "path": {"type": "string", "description": "Optional glob filter over workspace paths (e.g. work/**/*.py)."},
                        "case_sensitive": {"type": "boolean", "description": "Match case-sensitively (default false)."},
                        "context_lines": {"type": "integer", "minimum": 0, "maximum": 5, "description": "Lines of context before/after each match (default 0)."},
                        "max_matches": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Maximum matching lines to return (default 50; truncated=true when the cap is hit)."},
                        "include_content": {"type": "boolean", "description": "Return per-file hit snippets (contents) with the results (default false)."},
                        "content_max_chars": {"type": "integer", "minimum": 1, "maximum": 200000, "description": "Total character budget for snippets (default 8000)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["pattern"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_pipeline",
                "description": "Declarative deterministic orchestration over the durable session workspace in ONE tool call. stages = [{\"op\":\"list\",\"pattern\":\"work/**/*.py\",\"max_results\":200}, {\"op\":\"filter\",\"path_glob\":\"*.py\"} or {\"op\":\"filter\",\"max_size_bytes\":1048576}, {\"op\":\"read\",\"limit\":10,\"max_chars\":4000}, {\"op\":\"dedup\"}, {\"op\":\"aggregate\"}]. Items flow stage to stage. Use this when a task is a mechanical batch over files (list all work/**/*.py, read the first N, summarize) — it avoids repeated sandbox_read_file / sandbox_grep round trips and records ONE audit entry for the whole pipeline. Offline and deterministic; does not run arbitrary code.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "stages": {"type": "array", "items": {"type": "object"}, "description": "Ordered pipeline stages (1..10)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["stages"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_delete_file",
                "description": "Permanently delete ONE regular file under the session work/ tree (e.g. work/tmp.txt). Raises sandbox_auth_required first and the chat UI asks the user to authorize this single-use delete before it proceeds. Cannot delete inputs/, outputs/, or host files; for directories or batch deletion use sandbox_exec (same authorization flow).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Relative workspace path under work/."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_exec",
                "strict": False,
                "description": "Execute a shell command or an existing Python/Node script in the isolated workspace. Use command for inline code, pipes, file inspection and batch work; argv for a saved script. Choose exactly one. By default the server waits through busy capacity and returns final stdout/stderr in THIS call; do not poll or resubmit. Only set yield_time_ms for explicit background execution; then sandbox_get_job waits for the final result by default. Large output includes result_ref for sandbox_read_result. Runtime and sandbox session are selected automatically.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "description": "Shell script, including inline Python/Node via heredoc."},
                        "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600},
                        "yield_time_ms": {"type": "integer", "minimum": 0, "maximum": 10000},
                        "max_output_tokens": {"type": "integer", "minimum": 256, "maximum": 16000, "default": 4000},
                        "argv": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": 'For example: ["python", "main.py"] or ["node", "main.js"].',
                        },
                        "cwd": {"type": "string", "enum": ["."], "default": "."},
                        "runtime": {
                            "type": "string",
                            "enum": ["python-node", "python-node-browser"],
                            "default": "python-node",
                            "description": (
                                "Deprecated: both values run the same unified image; "
                                "browser, ffmpeg and the toolchain are always available."
                            ),
                        },
                        "sandbox_session_id": session_property,
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_get_job",
                "description": (
                    "Wait for the final result of an explicitly backgrounded sandbox job. "
                    "Omit wait_seconds to wait through queueing and execution in one call. "
                    "Use wait_seconds=0 only for an intentional immediate snapshot. Status values: "
                    "QUEUED / STARTING / RUNNING / SUCCEEDED / FAILED / CANCELLED / "
                    "EXPIRED. When queued, wait before retrying instead of "
                    "re-submitting the command."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "output_cursor": {"type": "object", "properties": {"stdout": {"type": "integer", "minimum": 0}, "stderr": {"type": "integer", "minimum": 0}}, "additionalProperties": False, "description": "Use next_output_cursor from the same job to receive only new output."},
                        "wait_seconds": {"type": "number", "minimum": 0, "maximum": 3600, "description": "Omit to wait until completion or the server queue deadline. Set 0 only for a nonblocking snapshot."},
                        "max_output_tokens": {"type": "integer", "minimum": 256, "maximum": 16000, "default": 4000},
                        "job_id": {
                            "type": "string",
                            "description": "The job_id returned by sandbox_exec.",
                        },
                    },
                    "required": ["job_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_cancel_job",
                "description": (
                    "Cancel a queued or running sandbox job by job_id. Queued jobs "
                    "are cancelled immediately; running jobs are terminated after "
                    "the execution supervisor stops the process tree."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "job_id": {
                            "type": "string",
                            "description": "The job_id returned by sandbox_exec.",
                        },
                    },
                    "required": ["job_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_validate_web_app",
                "description": (
                    "Validate a multi-file HTML/React/Vue teaching app after a successful build. "
                    "Use output_root (usually dist) and entry_path (usually dist/index.html) before "
                    "publishing. The server checks safe paths, relative assets, MIME/size limits and "
                    "returns a validation_id required by sandbox_publish_web_app."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "output_root": {"type": "string"},
                        "entry_path": {"type": "string"},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["output_root", "entry_path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_validate_interaction_contract",
                "description": (
                    "Validate a bidirectional subapp interaction contract stored as a JSON file "
                    "in the sandbox workspace (convention: lerarngraph.subapp.json). The contract "
                    "shape is {event_schema, state_schema, agent_triggers?, analytics?}. "
                    "Prefer this over inlining the contract into sandbox_publish_web_app: it "
                    "returns precise JSON Pointer errors and a stable checksum, and it cannot be "
                    "truncated by tool-argument JSON escaping. event_schema/state_schema must be "
                    "closed object schemas (top-level additionalProperties:false, depth<=16, "
                    "nodes<=1000, <=64KiB) without executable content, external $ref, or "
                    "caller-supplied patterns; event_schema must NOT include a 'type' field "
                    "(the host routes event type separately)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "Workspace-relative path to the contract JSON file, e.g. work/app/learngraph.subapp.json",
                        },
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_publish_web_app",
                "description": (
                    "Publish a validated multi-file teaching app as a durable interactive subapp. "
                    "Requires a successful validation_id from sandbox_validate_web_app; do not use "
                    "this for ordinary downloadable files. "
                    "Pass an optional interaction_contract to make the app a bidirectional "
                    "sub-application: the user interacts in an isolated iframe, their actions "
                    "reach you via subapp_observe, and you update the UI via subapp_patch_state. "
                    "When interaction_contract is omitted the app is published as a static "
                    "preview bundle (single-file downloads go through sandbox_publish_file)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "validation_id": {"type": "string"},
                        "title": {"type": "string"},
                        "contract_path": {
                            "type": "string",
                            "description": (
                                "Optional workspace-relative path to a validated "
                                "lerarngraph.subapp.json contract (run "
                                "sandbox_validate_interaction_contract first). "
                                "Pass either contract_path or interaction_contract, "
                                "never both."
                            ),
                        },
                        "preferred_height": {"type": "integer", "minimum": 160, "maximum": 900},
                        "interaction_contract": {
                            "type": "object",
                            "description": (
                                "Optional bidirectional contract. Shape: "
                                "{event_schema: <JSON Schema>, state_schema: <JSON Schema>, "
                                "agent_triggers: [{event_type, mode: 'explicit'}], "
                                "analytics: {enabled, track, summary_events, privacy}}. "
                                "event_schema describes user actions emitted by the app (e.g. "
                                "{question_id, selected}) — do NOT include a 'type' field, the "
                                "host routes the event type separately. state_schema describes "
                                "the complete state you write via subapp_patch_state (e.g. "
                                "{view, answers}). agent_triggers lists the explicit event "
                                "types that may invoke the Agent (only 'explicit' mode, never "
                                "high-frequency telemetry). analytics.enabled turns on generic "
                                "behavior capture; track lists semantic event names to capture "
                                "in full, summary_events lists high-frequency events to "
                                "aggregate, privacy is session|workspace|none. Both schemas "
                                "must be closed object schemas (top-level additionalProperties:"
                                "false, depth<=16, nodes<=1000, <=64KiB) and must not declare "
                                "executable content, callbacks, external $ref, or "
                                "caller-supplied patterns."
                            ),
                            "properties": {
                                "event_schema": {"type": "object"},
                                "state_schema": {"type": "object"},
                                "agent_triggers": {
                                    "type": "array",
                                    "maxItems": 16,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "event_type": {
                                                "type": "string",
                                                "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                            },
                                            "mode": {
                                                "type": "string",
                                                "enum": ["explicit"],
                                            },
                                        },
                                        "required": ["event_type"],
                                        "additionalProperties": False,
                                    },
                                },
                                "analytics": {
                                    "type": "object",
                                    "properties": {
                                        "enabled": {"type": "boolean"},
                                        "track": {
                                            "type": "array",
                                            "maxItems": 64,
                                            "items": {
                                                "type": "string",
                                                "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                            },
                                        },
                                        "summary_events": {
                                            "type": "array",
                                            "maxItems": 16,
                                            "items": {
                                                "type": "string",
                                                "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                            },
                                        },
                                        "privacy": {
                                            "type": "string",
                                            "enum": ["session", "workspace", "none"],
                                        },
                                    },
                                    "additionalProperties": False,
                                },
                            },
                            "required": ["event_schema", "state_schema"],
                            "additionalProperties": False,
                        },
                        "sandbox_session_id": session_property,
                    },
                    "required": ["validation_id", "title"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_transcribe_audio",
                "description": (
                    "Transcribe a workspace audio file with the user's configured ASR "
                    "Provider. The call runs on the host (the sandbox itself stays "
                    "offline and never sees credentials); the transcript is written back "
                    "into the workspace and returned. For exotic formats, first run "
                    "learngraph_tasks.audio_transcode in the sandbox (e.g. to 16 kHz mono mp3)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "Relative workspace audio path, e.g. inputs/lecture.mp3.",
                        },
                        "output_path": {
                            "type": "string",
                            "description": "Optional transcript path; defaults to work/transcripts/<name>.txt.",
                        },
                        "language": {
                            "type": "string",
                            "description": "Optional language hint such as zh or en.",
                        },
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_publish_image",
                "description": "Validate and publish a final user-facing PNG, JPEG, WebP, or GIF already generated in the sandbox. For internal visual inspection (contact sheets, frame checks), use sandbox_read_image instead.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "title": {"type": "string"},
                        "alt": {"type": "string"},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_read_image",
                "description": (
                    "Privately inspect a PNG, JPEG, WebP, or GIF image in the sandbox "
                    "workspace without publishing it to the user chat. Use this for "
                    "contact sheets, frame previews, and visual verification."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Relative workspace path to the image."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_publish_file",
                "description": (
                    "Publish ANY workspace file - including binary deliverables such as "
                    "PPTX, ZIP, PDF, XLSX or DOCX - into session outputs/, register it in the "
                    "unified file zone, and return a downloadable sandbox_artifact for the chat UI. "
                    "Usually pass only path and let the backend read the file from the workspace "
                    "or container; content is only for small UTF-8 text files."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        'verification_id':{'type':'string','description':'Required for HTML. Use frontend_verify on the exact file.'},
                        "expected_sha256": {"type":"string", "pattern":"^[0-9a-fA-F]{64}$",
                            "description":"Digest of the exact tested bytes; refuses changed files."},
                        "path": {
                            "type": "string",
                            "description": "Relative workspace path to publish (copied under outputs/). Binary files are fine; you do not need to read them first.",
                        },
                        "content": {
                            "type": "string",
                            "description": "Optional inline UTF-8 text. Omit for binary or already-existing files - the backend reads the file from the workspace/container.",
                        },
                        "title": {"type": "string"},
                        "display_mode": {
                            "type": "string",
                            "enum": ["inline", "artifact"],
                            "description": "Optional presentation mode: 'inline' embeds visual content directly into answer prose; 'artifact' (default) renders a standalone file viewer card.",
                        },
                        "sandbox_session_id": session_property,
                    },
                    "required": ["path"],
                    "additionalProperties": False,
                },
            },
        },
        # ── Sandbox toolkit (bash / todo / patch / git / search / fetch /
        #    subagent / skills / notebook) ──────────────────────────────
        {
            "type": "function",
            "function": {
                "name": "sandbox_bash",
                "description": (
                    "【批量操作首选】Preferred for batch/loop operations: run an arbitrary shell "
                    "command string inside the sandbox container via "
                    "bash -lc (the string is one argv element; no host shell is involved). "
                    "When a task needs loops over many files, filtering, dedup, or batch retries, "
                    "write one script and run it here once instead of repeated sandbox_read_file "
                    "or sandbox_grep calls. "
                    "Use this for toolchain work, file inspection, piping, loops and anything "
                    "sandbox_exec's script-file rule cannot express. Destructive commands "
                    "(rm/mv/... on work/ paths) require the same single-use user authorization "
                    "as sandbox_delete_file. The container stays offline: pip/npm install and "
                    "network access fail unless an approved egress policy is active. Interactive "
                    "or long-running foreground processes are blocked by the wall-clock timeout; "
                    "prefer writing a script for multi-line logic."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "description": "Shell command string, e.g. 'ls -la work && python main.py'."},
                        "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600, "description": "Optional wall-clock cap (defaults to the sandbox command limit)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["command"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_todo",
                "description": (
                    "Maintain a session-scoped task checklist (host-side, survives container "
                    "restarts). Actions: add(text), done(item_id), remove(item_id), list, clear. "
                    "Use it to track multi-step plans instead of relying on conversation memory."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "add", "done", "remove", "clear"], "description": "Checklist operation (default list)."},
                        "text": {"type": "string", "description": "New item text for action=add."},
                        "item_id": {"type": "string", "description": "Item id for action=done/remove (returned by add/list)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": [],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_apply_patch",
                "description": (
                    "Apply a unified diff (git-diff format) to the durable session workspace "
                    "host-side. Supports file create/modify/delete with fuzzy context matching "
                    "(fuzz=3 by default). File deletions go through the same single-use "
                    "authorization as sandbox_delete_file. Prefer this over many small "
                    "sandbox_edit_file calls when a change spans multiple hunks or files; the "
                    "patch text is returned as the tool result and applied atomically per file."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "patch": {"type": "string", "description": "Unified diff text (--- a/…, +++ b/…, @@ -l,c +l,c @@ hunks)."},
                        "fuzz": {"type": "integer", "minimum": 0, "maximum": 10, "description": "Context fuzz tolerance (default 3)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["patch"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_git",
                "description": (
                    "Run local git operations inside the sandbox workspace (offline; the "
                    "container cannot reach the network). argv-style: sandbox_git(args=[\"-C\", \"work/repo\", \"log\", \"--oneline\"]). "
                    "Destructive worktree mutations (git rm/checkout --/restore/mv on work/ "
                    "paths) require single-use user authorization. Network git commands "
                    "(clone/fetch/pull) fail here — use sandbox_git_clone for approved clones."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "args": {"type": "array", "items": {"type": "string"}, "description": "Git subcommand and arguments, e.g. [\"status\"] or [\"-C\", \"work/repo\", \"commit\", \"-am\", \"msg\"]."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["args"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_git_clone",
                "description": (
                    "Clone a public GitHub repository through the reviewed egress approval "
                    "channel. The network transfer runs host-side (the sandbox container stays "
                    "offline); the approved snapshot is materialized into the workspace and a "
                    "container-side git repository is initialized on it so subsequent "
                    "sandbox_git operations work. The first call raises an authorization card "
                    "the user must approve (single-use or persistent)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "owner": {"type": "string", "description": "GitHub owner/org, e.g. 'anthropics'."},
                        "repo": {"type": "string", "description": "Repository name."},
                        "ref": {"type": "string", "description": "Branch/tag/commit to pin (default HEAD)."},
                        "path": {"type": "string", "description": "Optional subdirectory to clone."},
                        "destination_root": {"type": "string", "description": "Workspace destination, e.g. 'work/git/<repo>'."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["owner", "repo", "destination_root"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_search_web",
                "description": (
                    "Search the web through the user-authorized SearchProvider. Host-side: the "
                    "sandbox container stays offline and results are limited to authorized "
                    "domains. Use for current information, docs lookups and quick facts."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search query (1-500 chars)."},
                        "max_results": {"type": "integer", "minimum": 1, "maximum": 12, "description": "Result cap (default 6)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["query"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_fetch",
                "description": (
                    "Read the full content of a public URL through the reviewed fetch "
                    "authorization channel (host-side; the sandbox container stays offline). "
                    "The first request to a new host raises an authorization card; approved "
                    "domains are reused afterwards. Returns the extracted page text."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "format": "uri", "description": "Public https URL to fetch."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["url"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_download",
                "description": (
                    "Download one public HTTPS file through the reviewed host-side "
                    "acquisition broker. The sandbox container stays offline: the broker "
                    "revalidates DNS/redirects, blocks private and metadata addresses, "
                    "bounds the response size, sanitizes the filename, and writes inert "
                    "bytes into the session workspace. The first host requires user "
                    "authorization; this tool never performs POST/PUT or arbitrary uploads."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "format": "uri", "description": "Public HTTPS file URL."},
                        "destination_path": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 1000,
                            "description": "Optional workspace-relative destination, normally inputs/downloads/<safe-name>."
                        },
                        "expected_sha256": {
                            "type": "string",
                            "pattern": "^[0-9a-fA-F]{64}$",
                            "description": "Optional expected SHA-256 of the downloaded bytes."
                        },
                        "sandbox_session_id": session_property,
                    },
                    "required": ["url"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_subagent",
                "description": (
                    "Delegate a background task with the main Agent's authorized tools, "
                    "workspace permissions and shared API budget. The child cannot delegate "
                    "further tasks. Returns a subagent_id; poll with sandbox_subagent_status. "
                    "Execution has no task token, cost, time, round or tool-call budget. "
                    "Status outcomes: completed (final answer delivered), partial (inspect the "
                    "available results), failed, "
                    "cancelled. Use the prompt to specify the intended files and deliverables. Use it to "
                    "parallelize independent research/implementation work inside the same workspace."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "Self-contained task description for the sub-agent."},
                        "tools": {"type": "array", "items": {"type": "string"}, "description": "Optional tool preferences for the task; the child retains the main Agent's authorized capabilities."},
                        "network_capability": {
                            "type": "string",
                            "enum": ["OFFLINE", "FETCH", "BROWSER", "RESTRICTED_EGRESS"],
                            "description": "Optional client intent. The server clamps it to the role/tool profile and may lower it; it never grants direct sandbox networking."
                        },
                        "write_set": {"type": "array", "items": {"type": "string"}, "description": "Optional preferred output directories; ordinary workspace permissions still apply."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["prompt"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_subagent_status",
                "description": "Poll the status and final result of a sandbox_subagent job (status: completed/partial/failed/timed_out/cancelled/queued/running). Only completed means a final answer was delivered; partial means inspect the available results and remaining work.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                    },
                    "required": ["subagent_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function", "function": {
                "name": "sandbox_subagent_control",
                "description": "Manage the ordinary child Agent conversation: pause at a safe checkpoint, resume it, or request user takeover. Returns agent_session_id for viewing the full conversation. Takeover is ready only when controller=user.",
                "parameters": {"type": "object", "properties": {
                    "subagent_id": {"type": "string"},
                    "operation": {"type": "string", "enum": ["pause", "resume", "takeover"]}
                }, "required": ["subagent_id", "operation"], "additionalProperties": False}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_subagent_wait",
                "description": "Wait for one or more sub-agent tasks to reach a terminal state (completed/partial/failed/timed_out/cancelled) or a timeout. mode=all waits for every task; mode=any returns as soon as one changes. Pass after_event_seq from a previous status/wait call to get incremental events. Prefer this over repeated sandbox_subagent_status polling.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagent_ids": {"type": "array", "items": {"type": "string"}, "description": "subagent_id values returned by sandbox_subagent."},
                        "mode": {"type": "string", "enum": ["any", "all"], "description": "any: return on first change; all: wait for every task (default all)."},
                        "timeout_ms": {"type": "integer", "minimum": 1000, "maximum": 60000, "description": "Max wait in ms (default 30000)."},
                        "after_event_seq": {"type": "integer", "minimum": 0, "description": "Return only events after this seq."},
                    },
                    "required": ["subagent_ids"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_subagent_cancel",
                "description": "Request cancellation of a running/queued sub-agent task. The task only reports cancelled after the worker confirms; while cancelling the snapshot may still show running.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                    },
                    "required": ["subagent_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_subagent_retry",
                "description": "Re-queue a sub-agent task as a new attempt (new job). scope=same keeps the original spec; scope=scoped lets you pass a narrower prompt_override (e.g. after partial/timeout). Old attempts stay in history.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                        "scope": {"type": "string", "enum": ["same", "scoped"], "description": "same keeps original spec; scoped allows prompt_override."},
                        "prompt_override": {"type": "string", "description": "New narrower prompt for scope=scoped retries."},
                        "note": {"type": "string", "description": "Optional reason for the retry."},
                    },
                    "required": ["subagent_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_skill_list",
                "description": "List the official LearnGraph skills (key, category, description) available for sandbox workflows.",
                "parameters": {
                    "type": "object",
                    "properties": {"sandbox_session_id": session_property},
                    "required": [],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_skill_read",
                "description": "Read the full SKILL.md instructions of an official skill (returned key from sandbox_skill_list).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "skill_key": {"type": "string", "description": "Official skill key, e.g. 'sandbox-files'."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["skill_key"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "sandbox_notebook",
                "description": (
                    "Persistent in-container Python REPL kernel. action=open starts a kernel "
                    "(returns kernel_id); action=execute(kernel_id, code) runs a cell and keeps "
                    "state across calls; action=close(kernel_id) tears it down. Use it instead of "
                    "repeated sandbox_exec when you need live interpreter state (imports, "
                    "variables) across steps."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["open", "execute", "close", "status"], "description": "Kernel operation (default open)."},
                        "kernel_id": {"type": "string", "description": "Kernel id returned by action=open; required for execute/close/status."},
                        "code": {"type": "string", "description": "Python cell source for action=execute."},
                        "interpreter": {"type": "string", "enum": ["python"], "description": "Kernel interpreter (python only in v1)."},
                        "sandbox_session_id": session_property,
                    },
                    "required": ["action"],
                    "additionalProperties": False,
                },
            },
        },
    ]
