from typing import Any

from app.services.canvas_cards import MAX_MAGIC_CARD_PREVIEW_CHARS

from .base import function_definition


def canvas_tool_definitions() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": "canvas_get_render_contract",
                "description": (
                    "Read the LearnGraph conversation canvas render contract: "
                    "available pixel width, height limits, theme, locale, and "
                    "whether declarative or React-sandbox cards are available. "
                    "Call this before emitting a card."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "available_width": {
                            "type": "integer",
                            "minimum": 280,
                            "maximum": 1600,
                        },
                        "theme": {"type": "string", "enum": ["light", "dark"]},
                        "locale": {"type": "string"},
                        "reduced_motion": {"type": "boolean"},
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "canvas_emit_trusted_component",
                "description": (
                    "Publish a channel-A declarative trusted component into the "
                    "assistant message stream (weather_card, metric_card, "
                    "option_group, single_choice, multiple_choice, fill_blank, "
                    "short_answer_table, image_frame, code_trainer). Prefer this over free-form "
                    "HTML/React for forms and metrics. For real-time weather, call get_weather "
                    "which automatically renders the official native WeatherCard; never emit a "
                    "duplicate weather_card after get_weather. "
                    "CRITICAL: never pass JSON null for optional fields — omit them. "
                    "Option cards need non-empty options[{id,label}]; "
                    "single/multiple choice need title or prompt; "
                    "fill_blank needs title/prompt (blank_ids default to [answer]); "
                    "weather_card requires location, condition, temperature_c. "
                    "For graded practice, include correct_option_ids (or option.is_correct) "
                    "and optional explanation so the UI can grade after the learner confirms. "
                    "When emitting multiple practice questions in one turn, emit them "
                    "as consecutive trusted components so the client stacks them into "
                    "one paged exercise control. "
                    "For programming practice use code_trainer: props={title,description,language,"
                    "starter_code,stdin,tests:[{name,stdin,expected_stdout}],time_limit_ms}. "
                    "Python/javascript/typescript run only in the browser; all other languages "
                    "send code as a prompt for AI reasoning, never execute them with server tools. "
                    "Use single-file stdin/stdout algorithms. JS/TS provide stdin:string, readline(), "
                    "print()/console.log(); no Node.js modules. Tests are public practice examples, "
                    "not hidden tests or trusted grades. allowed_events=['submit']."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "component_type": {
                            "type": "string",
                            "enum": [
                                "weather_card",
                                "metric_card",
                                "option_group",
                                "single_choice",
                                "multiple_choice",
                                "fill_blank",
                                "short_answer_table",
                                "image_frame",
                                "goal_draft_editor",
                                "question_batch",
                                "code_trainer",
                            ],
                        },
                        "props": {
                            "type": "object",
                            "description": (
                                "Component data. Examples: "
                                'single_choice → {title, description, options:[{id,label}], '
                                'correct_option_ids:["a"], explanation:"..."}; '
                                'question_batch → {title, questions:[{key, prompt, input_type, options}]}; '
                                "For each choice card, put the complete question and any context "
                                "needed to answer in title or description, never just a topic or "
                                "question number. For question_batch, put it in each item's prompt. "
                                "Each page must stand on its own. A graded "
                                "single-choice question must have exactly one defensible answer. "
                                'fill_blank → {title, prompt, blank_ids:["answer"], '
                                'correct_answers:["..."]}; '
                                'weather_card → {location, condition, temperature_c}. '
                                "Do not include null values."
                            ),
                        },
                        "component_id": {"type": "string"},
                        "allowed_events": {
                            "type": "array",
                            "items": {"type": "string"},
                            "maxItems": 10,
                        },
                        "schema_version": {"type": "string"},
                    },
                    "required": ["component_type", "props"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "canvas_emit_magic_card",
                "description": (
                    "Publish a channel-B magic_card Message Part from a complete, "
                    "self-contained preview_html document or fragment. Inline HTML, "
                    "CSS, and JavaScript run inside an opaque-origin sandboxed iframe "
                    "(with WebGL, Canvas, Pointer Lock, fullscreen, and host-injected "
                    "offline ES Module Import Map), not the host DOM. Preinstalled local "
                    "libraries available via `<script type=\"module\">` without network: "
                    "`three` (and `three/addons/*` such as `PointerLockControls.js`, "
                    "`OrbitControls.js`), `echarts`, `d3`, `matter-js`, `p5`. "
                    "Include all executable source in this call; do not depend on "
                    "sandbox files or a React build. Do not use external CDN or "
                    "remote scripts, images, fonts, fetch, WebSocket, or other "
                    "network resources. Do not use this for ordinary forms."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string"},
                        "fallback_text": {"type": "string"},
                        "card_id": {"type": "string"},
                        "version": {"type": "integer", "minimum": 1, "maximum": 10_000},
                        "preferred_height": {
                            "type": "integer",
                            "minimum": 120,
                            "maximum": 900,
                        },
                        "max_height": {
                            "type": "integer",
                            "minimum": 160,
                            "maximum": 1600,
                            "description": "Optional max viewport height in pixels when height_mode is 'bounded'.",
                        },
                        "height_mode": {
                            "type": "string",
                            "enum": ["auto", "aspect-ratio", "fixed", "bounded"],
                            "description": (
                                "Sizing strategy handled by the runtime: 'auto' (default for interactive HTML, "
                                "auto-fits content height bidirectionally), 'aspect-ratio' (proportional scaling), "
                                "'bounded' (auto-fits up to max_height with internal scroll), or 'fixed' "
                                "(explicit viewport height for 3D/games/full-canvas apps)."
                            ),
                        },
                        "aspect_ratio": {
                            "type": "string",
                            "description": "Optional CSS ratio such as '16 / 9' when height_mode is 'aspect-ratio'.",
                        },
                        "preview_html": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_MAGIC_CARD_PREVIEW_CHARS,
                            "description": (
                                "Complete self-contained inline HTML/CSS/JavaScript. "
                                "Include `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">`, "
                                "`* { box-sizing: border-box; }`, `body { margin: 0; overflow-wrap: anywhere; }`, "
                                "`img, video, svg { max-width: 100%; height: auto; }`, `pre { overflow-x: auto; }`, "
                                "and responsive grids (`repeat(auto-fit, minmax(min(100%, 240px), 1fr))`) so content "
                                "fits narrow mobile screens without horizontal clipping. "
                                "Local ES Module imports (`three`, `three/addons/*`, "
                                "`echarts`, `d3`, `matter-js`, `p5`) resolve offline "
                                "through the host Import Map; external network access "
                                "is blocked by the host sandbox."
                            ),
                        },
                        "display_mode": {
                            "type": "string",
                            "enum": ["inline", "artifact"],
                            "description": "Optional presentation mode: 'inline' embeds visual content seamlessly into the answer; 'artifact' renders a standalone artifact card.",
                        },
                        "goal_id": {"type": "string"},
                        "node_id": {"type": "string"},
                    },
                    "required": ["title", "preview_html"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "artifact_publish_card",
                "description": (
                    "Publish a card you emitted earlier (canvas_emit_magic_card "
                    "or canvas_emit_trusted_component) as an immutable version "
                    "in the workspace artifacts page. Publishing freezes the "
                    "card's current preview as a version and marks the card "
                    "published; later draft edits never change a published "
                    "version, and repeated publishes create v2, v3, ... "
                    "versions. Call this ONLY when the card is the final "
                    "deliverable for the user's request — not during draft "
                    "iteration. Use the card_id from the emit tool's result."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "card_id": {
                            "type": "string",
                            "description": (
                                "The card_id returned by canvas_emit_magic_card "
                                "or canvas_emit_trusted_component for the card to publish."
                            ),
                        },
                        "release_notes": {
                            "type": "string",
                            "description": "Optional short release notes for this version.",
                        },
                    },
                    "required": ["card_id"],
                    "additionalProperties": False,
                },
            },
        },
    ]


def model_invocation_tool_definitions() -> list[dict[str, Any]]:
    return [
        function_definition(
            "transcribe_audio",
            "Transcribe an authorized workspace audio file with the configured ASR model, including audio received via WeChat/Feishu. Pass its file_id; SILK voice is decoded to WAV automatically. Use sandbox_transcribe_audio for audio that only exists in the sandbox.",
            {
                "file_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "language": {"type": "string", "maxLength": 32},
                "provider_id": {"type": "string", "maxLength": 36},
                "model_id": {"type": "string", "maxLength": 160},
            },
            required=["file_id"],
        ),
        function_definition(
            "analyze_image",
            "Call the configured vision functional model to inspect an authorized workspace image.",
            {
                "file_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "prompt": {"type": "string", "minLength": 1, "maxLength": 4000},
                "provider_id": {"type": "string", "maxLength": 36},
                "model_id": {"type": "string", "maxLength": 160},
            },
            required=["file_id", "prompt"],
        ),
    ]


def chart_tool_definitions() -> list[dict[str, Any]]:
    return [
        function_definition(
            "create_chart",
            "Use for standalone pie charts or durable charts with structured citations. Prefer inline declarations for ordinary charts; never duplicate one. For real-world data pass authoritative sources from search results. Mark illustrative data example and supplied inputs provided; citations alone do not verify values.",
            {
                "type": {"type": "string", "enum": ["pie", "line", "bar"]},
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "labels": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": {"type": "string", "maxLength": 160},
                },
                "series": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 8,
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": 120,
                            },
                            "values": {
                                "type": "array",
                                "minItems": 1,
                                "maxItems": 100,
                                "items": {"type": "number"},
                            },
                            "color": {
                                "type": "string",
                                "pattern": "^#[0-9A-Fa-f]{6}$",
                            },
                        },
                        "required": ["name", "values"],
                        "additionalProperties": False,
                    },
                },
                "show_legend": {"type": "boolean"},
                "show_values": {"type": "boolean"},
                "data_kind": {"type": "string", "enum": ["provided", "example", "unverified"]},
                "source_note": {"type": "string", "maxLength": 500},
                "time_range": {"type": "string", "maxLength": 120},
                "unit": {"type": "string", "maxLength": 48},
                "sources": {
                    "type": "array",
                    "maxItems": 8,
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["title", "url"],
                        "properties": {
                            "title": {"type": "string", "minLength": 1, "maxLength": 240},
                            "url": {"type": "string", "format": "uri", "minLength": 1, "maxLength": 1000},
                            "note": {"type": "string", "maxLength": 500},
                        },
                    },
                    "description": (
                        "REQUIRED for any chart with real-world data: the "
                        "authoritative sources (title + URL) behind the "
                        "numbers, obtained from search_web / fetch_web_page. "
                        "Never fabricate figures, ratios, or trends; without "
                        "a citable source, do not draw a data chart."
                    ),
                },
            },
            required=["type", "title", "labels", "series"],
        ),
        function_definition(
            "read_chart",
            "Read a saved chart in this conversation. Pass chart_id or the visible chart/document part_id as chart_id. For documents with multiple charts, pass the child chart block ID as node_id. Null is missing, never zero.",
            {
                "chart_id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 36,
                },
                "node_id": {"type": "string", "minLength": 1, "maxLength": 100},
            },
            required=["chart_id"],
        ),
    ]
