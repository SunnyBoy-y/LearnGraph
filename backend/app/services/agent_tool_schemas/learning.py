from typing import Any


def voice_practice_tool_definitions() -> list[dict[str, Any]]:
    """Voice-only durable exercise creation for the background Agent lane."""

    return [
        {
            "type": "function",
            "function": {
                "name": "voice_practice_create",
                "description": (
                    "Create durable LearnGraph Exercise rows for a voice practice task. "
                    "Return 1 to 5 questions tied to an existing graph node. "
                    "The answer key is stored server-side and is never shown in the "
                    "Exercise view; users submit answers through the voice answer tool."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
                        "title": {"type": "string", "minLength": 1, "maxLength": 200},
                        "questions": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 5,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "question_type": {
                                        "type": "string",
                                        "enum": [
                                            "single_choice",
                                            "multiple_choice",
                                            "true_false",
                                            "fill_blank",
                                            "short_answer",
                                        ],
                                    },
                                    "prompt": {"type": "string", "minLength": 1, "maxLength": 2_000},
                                    "options": {
                                        "type": "array",
                                        "items": {"type": "string", "maxLength": 300},
                                        "maxItems": 8,
                                    },
                                    "answer_key": {
                                        "oneOf": [
                                            {"type": "string", "minLength": 1, "maxLength": 2_000},
                                            {"type": "array", "items": {"type": "string", "maxLength": 300}, "minItems": 1, "maxItems": 8},
                                        ]
                                    },
                                    "explanation": {"type": "string", "maxLength": 2_000},
                                    "difficulty": {"type": "string", "enum": ["easy", "medium", "hard"]},
                                    "rubric_points": {"type": "array", "items": {"type": "string", "maxLength": 300}, "maxItems": 12},
                                },
                                "required": ["question_type", "prompt", "answer_key"],
                                "additionalProperties": False,
                            },
                        },
                    },
                    "required": ["node_id", "title", "questions"],
                    "additionalProperties": False,
                },
            },
        }
    ]


def learning_orchestration_tool_definitions() -> list[dict[str, Any]]:
    """First-party planning tools whose writes always remain reviewable.

    Roadmap and schedule tools are supplied by ``MCPAndSkillService``.  A
    graph proposal needs the current durable Message IDs, so it lives in
    this session-aware runtime instead of the context-free extension
    dispatcher.
    """

    node_schema = {
        "type": "object",
        "properties": {
            "ref": {
                "type": "string",
                "minLength": 1,
                "maxLength": 80,
                "pattern": r"^[A-Za-z0-9][A-Za-z0-9_.:-]*$",
            },
            "change": {"type": "string", "enum": ["add", "update"]},
            "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
            "label": {"type": "string", "minLength": 1, "maxLength": 200},
            "description": {
                "type": "string",
                "minLength": 1,
                "maxLength": 2_000,
            },
            "node_type": {
                "type": "string",
                "enum": ["root", "concept", "principle", "method", "application", "practice", "lab", "assessment", "open"],
            },
            "rationale": {
                "type": "string",
                "minLength": 1,
                "maxLength": 1_000,
            },
        },
        "required": [
            "ref",
            "change",
            "label",
            "description",
            "node_type",
            "rationale",
        ],
        "additionalProperties": False,
    }
    from app.domain.schemas.graphs import ConversationGraphMaterial, RelationSource

    material_schema = ConversationGraphMaterial.model_json_schema()
    edge_schema = {
        "type": "object",
        "properties": {
            "source_ref": {"type": "string", "minLength": 1, "maxLength": 80},
            "target_ref": {"type": "string", "minLength": 1, "maxLength": 80},
            "relation": {
                "type": "string",
                "enum": [
                    "contains",
                    "prerequisite",
                    "related",
                    "contrast",
                    "application",
                    "analogy",
                ],
            },
            "origin": {"type": "string", "enum": ["explicit", "inferred", "model"]},
            "conditions": {"type": "string", "maxLength": 1000},
            "evidence": {"type": "array", "items": RelationSource.model_json_schema(), "maxItems": 8},
            "replace_edge_id": {"type": "string", "maxLength": 36},
            "previous_relation": {"type": "string", "description": "Required with replace_edge_id for a reviewed change to a live non-contains edge"},
            "replace_in_draft": {"type": "string", "description": "Prior pending relation on these same endpoints to replace, not append"},
            "rationale": {
                "type": "string",
                "minLength": 1,
                "maxLength": 1_000,
            },
        },
        "required": ["source_ref", "target_ref", "relation", "rationale"],
        "additionalProperties": False,
    }
    return [
        {
            "type": "function",
            "function": {
                "name": "lg_graph_create",
                "description": (
                    "Create a NEW reviewable target-graph proposal for the "
                    "confirmed Goal bound to this session (first generation "
                    "only). Use this only when the Goal has no graph yet; if a "
                    "candidate or published graph already exists, use "
                    "lg_graph_propose_change to update it instead. This tool "
                    "writes a reviewable proposal and never mutates the "
                    "formal graph by itself: the user confirms the review "
                    "card, and that confirmation is treated as the review "
                    "passing — the graph is created, published and the Goal "
                    "approved at that moment, and the Session binds it. "
                    "Use contains for hierarchy, at most 12 layers. Choose depth by learning needs. "
                    "For comprehensive coverage call again with draft_id and append only the next batch. Reuse existing refs in edges and cite verified source chunks as materials. "
                    "Self-validate before calling: exactly one root; unique "
                    "non-duplicate labels; every non-root node has exactly "
                    "one contains parent; no prerequisite/contains cycles; "
                    "no self-loop edges. "
                    "Invalid proposals are rejected and no review card is "
                    "shown."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "draft_id": {"type": "string", "maxLength": 36},
                        "draft_version": {"type": "integer", "minimum": 1},
                        "replace_refs": {"type": "array", "items": {"type": "string"}, "maxItems": 16},
                        "materials": {"type": "array", "items": material_schema, "maxItems": 24},
                        "graph_title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 80,
                        },
                        "summary": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 2_000,
                        },
                        "nodes": {
                            "type": "array",
                            "items": node_schema,
                            "minItems": 0,
                            "maxItems": 16,
                        },
                        "edges": {
                            "type": "array",
                            "items": edge_schema,
                            "maxItems": 32,
                        },
                    },
                    "required": ["graph_title", "summary", "nodes", "edges"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_graph_propose_change",
                "description": (
                    "Update an EXISTING candidate or published graph that "
                    "belongs to the Goal of this session: propose an "
                    "incremental reviewed change set (split a node into "
                    "next-layer children, fix a label or description). Use "
                    "lg_graph_create first when the Goal has no graph yet. "
                    "This tool never publishes or mutates the formal graph; "
                    "the user confirms the review card before the change is "
                    "applied. graph_id defaults to the graph bound to this "
                    "session, falling back to the session Goal's latest "
                    "graph. Read the current graph first with lg_graph_read; "
                    "Append another batch to the pending review with its draft_id. Use materials to attach verified source chunks to existing nodes. "
                    "For corrections supply draft_version and replace_refs or replace_in_draft. For relationship-only requests keep nodes empty, never alter contains. "
                    "Use analogy for structural correspondence, not prerequisite. Cite both endpoint excerpts with side, file_id, chunk_id, start, length and conditions. Distinguish explicit from inferred. "
                    "Keep exactly one root and reuse existing concepts. Every new "
                    "node needs one contains parent. A new subtree may attach to "
                    "the existing tree through one parent. Avoid prerequisite or "
                    "contains cycles and duplicate labels. Invalid proposals are rejected and "
                    "no review card is shown."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "graph_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 36,
                            "description": "Optional explicit graph to update; defaults to the graph bound to this session or the Goal's latest graph.",
                        },
                        "draft_id": {"type": "string", "maxLength": 36},
                        "draft_version": {"type": "integer", "minimum": 1},
                        "replace_refs": {"type": "array", "items": {"type": "string"}, "maxItems": 16},
                        "materials": {"type": "array", "items": material_schema, "maxItems": 24},
                        "graph_title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 80,
                        },
                        "summary": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 2_000,
                        },
                        "nodes": {
                            "type": "array",
                            "items": node_schema,
                            "minItems": 0,
                            "maxItems": 16,
                        },
                        "edges": {
                            "type": "array",
                            "items": edge_schema,
                            "maxItems": 32,
                        },
                    },
                    "required": ["graph_title", "summary", "nodes", "edges"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_read",
                "description": (
                    "Read the Goal currently bound to this session (and the Graph "
                    "bound to it, if any). Use before creating or proposing anything "
                    "so you never duplicate an existing Goal or propose a graph for "
                    "the wrong target. This tool is read-only."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "goal_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 36,
                            "description": "Optional explicit Goal id; defaults to the session-bound Goal.",
                        }
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_create",
                "description": (
                    "Create a Goal draft from the current conversation and bind it to "
                    "this session, so later Goal/Graph tools can act on it. Only call "
                    "this after the user's intent is clear enough to name a subject "
                    "title; ask 1-3 targeted questions first when key facts are "
                    "missing. The Goal stays a reviewable draft (status "
                    "\"clarifying\") unless auto_confirm=true and the user has "
                    "explicitly agreed in this conversation. Never fabricate the "
                    "user's deadline, availability, or desired outcome."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 240,
                            "description": "Clean subject/topic phrase, e.g. \"数据库原理与应用\".",
                        },
                        "raw_prompt": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 10_000,
                            "description": "Optional original user request; defaults to the source user message.",
                        },
                        "intent": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 240,
                            "description": "Main learning scenario, e.g. \"考试\", \"项目\", \"面试\".",
                        },
                        "time_limit": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 120,
                            "description": "Narrative time budget the user stated, e.g. \"每天 2 小时\".",
                        },
                        "desired_outcome": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 4_000,
                            "description": "How the user wants to verify learning.",
                        },
                        "constraints": {
                            "type": "object",
                            "description": "Structured constraints (file ids, clarification answers, etc.).",
                        },
                        "assumptions": {
                            "type": "array",
                            "items": {"type": "object"},
                            "description": "Transparent assumptions made; each entry needs source/field/assumption keys.",
                        },
                        "auto_confirm": {
                            "type": "boolean",
                            "description": "Set the Goal to confirmed only when the user explicitly agreed in this conversation.",
                        },
                    },
                    "required": ["title"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_confirm",
                "description": (
                    "Confirm the Goal bound to this session (draft -> confirmed). "
                    "Call only after the user explicitly agreed to the Goal in this "
                    "conversation. Optionally update Goal fields in the same call. "
                    "Once confirmed, lg_graph_create becomes available."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 240,
                        },
                        "intent": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 240,
                        },
                        "time_limit": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 120,
                        },
                        "desired_outcome": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 4_000,
                        },
                        "target_weight": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 100,
                        },
                        "availability": {"type": "object"},
                        "preferences": {"type": "object"},
                        "constraints": {"type": "object"},
                        "assumptions": {
                            "type": "array",
                            "items": {"type": "object"},
                        },
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_ask",
                "description": (
                    "In an interactive channel with cards, ask the user a Goal question with a card. "
                    "When this tool is unavailable, follow the channel's fallback rules. Emit a single_choice / multiple_choice "
                    "card for selection questions, or fill_blank / "
                    "short_answer_table for open answers. Keep it to one "
                    "question per card and prefer 3-5 options; questions must "
                    "change the Goal boundary, depth, or acceptance criteria. "
                    "After emitting, briefly tell the user to answer the card "
                    "and stop; the answer arrives as the next user message, "
                    "then continue (create/confirm the Goal or propose the "
                    "graph). Never fabricate the user's answer."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "question": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 500,
                            "description": "The question shown as the card title.",
                        },
                        "input_type": {
                            "type": "string",
                            "enum": [
                                "single_choice",
                                "multiple_choice",
                                "fill_blank",
                                "short_answer_table",
                                "date",
                            ],
                            "description": "Defaults to single_choice. Use date for time/date questions — the card renders a calendar with the user's learning schedule.",
                        },
                        "options": {
                            "type": "array",
                            "maxItems": 8,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "id": {
                                        "type": "string",
                                        "minLength": 1,
                                        "maxLength": 80,
                                    },
                                    "label": {
                                        "type": "string",
                                        "minLength": 1,
                                        "maxLength": 500,
                                    },
                                    "description": {
                                        "type": "string",
                                        "maxLength": 2_000,
                                    },
                                },
                                "required": ["id", "label"],
                                "additionalProperties": False,
                            },
                            "description": "Required for single/multiple choice.",
                        },
                        "allow_custom": {
                            "type": "boolean",
                            "description": "Let the user type their own answer (default true).",
                        },
                        "allow_skip": {
                            "type": "boolean",
                            "description": "Let the user skip; a transparent assumption is recorded (default true).",
                        },
                        "component_id": {
                            "type": "string",
                            "description": "Optional stable card id so a follow-up can reference it.",
                        },
                    },
                    "required": ["question"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_ask_batch",
                "description": (
                    "Ask 2-5 related Goal-clarification questions in ONE "
                    "aggregated card (preferred over lg_goal_ask for any "
                    "batch of questions). Each sub-question is a small "
                    "control: single_choice / multiple_choice for selection, "
                    "fill_blank / short_answer_table for open answers. The "
                    "user submits all answers together; they arrive as the "
                    "next user message. Only ask questions that change the "
                    "Goal boundary, depth, order, or acceptance criteria — "
                    "never a fixed questionnaire. One card per batch; keep 3-5 "
                    "options per choice question. Each prompt must ask a complete question "
                    "with the context needed to answer it on its own. After emitting, tell the "
                    "user to answer the card and stop."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 500,
                            "description": "Card title, e.g. 目标澄清（3 个问题，一次提交）.",
                        },
                        "questions": {
                            "type": "array",
                            "minItems": 2,
                            "maxItems": 8,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "key": {
                                        "type": "string",
                                        "minLength": 1,
                                        "maxLength": 80,
                                    },
                                    "prompt": {
                                        "type": "string",
                                        "minLength": 1,
                                        "maxLength": 500,
                                    },
                                    "input_type": {
                                        "type": "string",
                                        "enum": [
                                            "single_choice",
                                            "multiple_choice",
                                            "fill_blank",
                                            "short_answer_table",
                                            "date",
                                        ],
                                    },
                                    "options": {
                                        "type": "array",
                                        "maxItems": 8,
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "id": {
                                                    "type": "string",
                                                    "minLength": 1,
                                                    "maxLength": 80,
                                                },
                                                "label": {
                                                    "type": "string",
                                                    "minLength": 1,
                                                    "maxLength": 500,
                                                },
                                                "description": {
                                                    "type": "string",
                                                    "maxLength": 2_000,
                                                },
                                            },
                                            "required": ["id", "label"],
                                            "additionalProperties": False,
                                        },
                                        "description": "Required for choice questions.",
                                    },
                                    "allow_custom": {
                                        "type": "boolean",
                                        "description": "Let the user type their own answer (default true).",
                                    },
                                    "allow_skip": {
                                        "type": "boolean",
                                        "description": "Let the user skip this sub-question (default true).",
                                    },
                                    "required": {
                                        "type": "boolean",
                                        "description": "Block submit until answered (default false).",
                                    },
                                },
                                "required": ["key", "prompt"],
                                "additionalProperties": False,
                            },
                        },
                        "component_id": {
                            "type": "string",
                            "description": "Optional stable card id for follow-ups.",
                        },
                    },
                    "required": ["title", "questions"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "lg_goal_edit_draft",
                "description": (
                    "Open the Goal draft in a two-way editable card (sub-page "
                    "style) so the user can directly adjust title / intent / "
                    "time limit / desired outcome before confirmation. Use it "
                    "when the user wants to tweak the Goal instead of answering "
                    "question by question, or after a first draft exists. The "
                    "user edits the fields and submits; the edited values "
                    "arrive as the next user message, then confirm the Goal "
                    "with lg_goal_confirm using those values. Requires a "
                    "session-bound Goal (create it first with lg_goal_create)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "goal_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 36,
                            "description": "Optional explicit Goal id; defaults to the session-bound Goal.",
                        },
                        "focus": {
                            "type": "string",
                            "enum": ["title", "time", "outcome", "all"],
                            "description": "Which fields to highlight; defaults to all.",
                        },
                    },
                    "additionalProperties": False,
                },
            },
        },
    ]
