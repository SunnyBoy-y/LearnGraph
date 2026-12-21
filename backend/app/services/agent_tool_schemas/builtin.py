from typing import Any

BUILTIN_TOOL_PERMISSIONS: dict[str, list[str]] = {
    "builtin.review.list_due": ["mastery.read"],
    "builtin.graph.read": ["graph.read"],
    "builtin.graph.cover.read": ["graph.read"],
    "builtin.graph.cover.update": ["graph.write"],
    "builtin.graph.update_candidate_node": ["graph.write"],
    "builtin.roadmap.read": ["roadmap.read"],
    "builtin.roadmap.replan": ["roadmap.write"],
    "builtin.action.list": ["roadmap.read"],
    "builtin.action.create": ["roadmap.write"],
    "builtin.action.update": ["roadmap.write"],
    "builtin.learning.mastery.read": ["learning.read"],
    "builtin.learning.evidence.record": ["learning.write"],
    "builtin.usage.summary": ["usage.read"],
    "builtin.usage.budget.create": ["usage.write"],
    "builtin.usage.budget.update": ["usage.write"],
    "builtin.skills.announce_usage": [],
    "builtin.skills.list": ["workspace.read"],
    "builtin.skills.read": ["workspace.read"],
    "builtin.skills.install": ["workspace.write"],
    "builtin.skills.create": ["workspace.write"],
    "builtin.skills.write_file": ["workspace.write"],
    "builtin.skills.set_enabled": ["workspace.write"],
    "builtin.skills.delete.request": ["workspace.write"],
    "builtin.mcp.list": ["workspace.read"],
    "builtin.mcp.register": ["workspace.write"],
    "builtin.mcp.update": ["workspace.write"],
    "builtin.mcp.set_enabled": ["workspace.write"],
    "builtin.mcp.delete": ["workspace.write"],
}

# Extension self-service tools: the Agent can manage the same skill/MCP surface
# the user configures by clicking, gated by settings and workspace permission.
MANAGEMENT_TOOL_NAMES = {
    "builtin.skills.list",
    "builtin.skills.read",
    "builtin.skills.install",
    "builtin.skills.create",
    "builtin.skills.write_file",
    "builtin.skills.set_enabled",
    "builtin.skills.delete.request",
    "builtin.mcp.list",
    "builtin.mcp.register",
    "builtin.mcp.update",
    "builtin.mcp.set_enabled",
    "builtin.mcp.delete",
}

# Small, high-recall L1 set. These low-risk/read-heavy tools remain visible in
# progressive mode; the rest of the first-party extension catalog is loaded by
# capability id/family. Skill usage announcement stays resident because a
# loaded SKILL.md explicitly requires it before applying the workflow.
CORE_BUILTIN_TOOL_NAMES = {
    "builtin.review.list_due",
    "builtin.graph.read",
    "builtin.graph.cover.read",
    "builtin.graph.cover.update",
    "builtin.roadmap.read",
    "builtin.action.list",
    "builtin.learning.mastery.read",
    "builtin.skills.announce_usage",
}

# The same bounded definitions back both declarative Skills and Agent function
# calls.  They intentionally expose domain operations rather than database or
# HTTP implementation details, so a tool cannot escape its workspace scope.
BUILTIN_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "builtin.review.list_due": {
        "function_name": "lg_review_list_due",
        "description": "Read the currently due LearnGraph review nodes.",
        "parameters": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 100}},
            "additionalProperties": False,
        },
    },
    "builtin.graph.read": {
        "function_name": "lg_graph_read",
        "description": "Read a permitted target graph and optionally retrieve matching nodes by label or description.",
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "query": {"type": "string", "maxLength": 500},
                "limit": {"type": "integer", "minimum": 1, "maximum": 80},
                "edge_limit": {"type": "integer", "minimum": 1, "maximum": 240},
            },
            "required": ["graph_id"],
            "additionalProperties": False,
        },
    },
    "builtin.graph.cover.read": {
        "function_name": "lg_graph_cover_read",
        "description": "Read the current graph cover and available cover modes for a permitted graph.",
        "parameters": {
            "type": "object",
            "properties": {"graph_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            "required": ["graph_id"], "additionalProperties": False,
        },
    },
    "builtin.graph.cover.update": {
        "function_name": "lg_graph_cover_update",
        "description": (
            "Change a graph cover using a generated cover, a built-in template, "
            "a validated image data URL, safe static SVG, or AI generation. "
            "AI cover generation is two-phase: mode='ai_draft' returns an "
            "editable brief for the user to review, and mode='ai' submits that "
            "confirmed brief to a background worker. engine='svg' has the text "
            "model draw a vector cover (no image-model spend); engine='image' "
            "calls the workspace image Provider for a raster cover."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "mode": {"type": "string", "enum": ["generated", "template", "image", "svg", "ai_draft", "ai"]},
                "template": {"type": "string", "enum": ["ancient", "literature", "history", "science", "chemistry", "paper", "midnight", "sunrise"]},
                "image_data_url": {"type": "string", "maxLength": 2800000},
                "svg": {"type": "string", "maxLength": 48000},
                "engine": {"type": "string", "enum": ["svg", "image"]},
                "prompt": {"type": "string", "maxLength": 2000},
                "hint": {"type": "string", "maxLength": 500},
            },
            "required": ["graph_id", "mode"], "additionalProperties": False,
        },
    },
    "builtin.graph.update_candidate_node": {
        "function_name": "lg_graph_update_candidate_node",
        "description": "Update one node in a candidate graph revision. Published graphs are immutable and must go through a reviewed proposal instead.",
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "expected_revision": {"type": "integer", "minimum": 1},
                "label": {"type": "string", "minLength": 1, "maxLength": 200},
                "description": {"type": "string", "maxLength": 4000},
                "target_weight": {"type": "integer", "minimum": 1, "maximum": 100},
                "attention_state": {"type": "string", "maxLength": 40},
                "external_concept_id": {"type": "string", "maxLength": 255},
            },
            "required": ["graph_id", "node_id", "expected_revision"],
            "additionalProperties": False,
        },
    },
    "builtin.roadmap.read": {
        "function_name": "lg_roadmap_read",
        "description": "Read a permitted roadmap by roadmap ID or the latest roadmap for a Goal.",
        "parameters": {
            "type": "object",
            "properties": {
                "goal_id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 36,
                    "description": "Optional Goal ID (provide either goal_id or roadmap_id).",
                },
                "roadmap_id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 36,
                    "description": "Optional Roadmap ID (provide either goal_id or roadmap_id).",
                },
            },
            "oneOf": [{"required": ["goal_id"]}, {"required": ["roadmap_id"]}],
            "additionalProperties": False,
        },
    },
    "builtin.roadmap.replan": {
        "function_name": "lg_roadmap_replan",
        "description": "Create a new reviewable roadmap draft from a Goal's current graph and verified learning facts. It never publishes the roadmap.",
        "parameters": {
            "type": "object",
            "properties": {"goal_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            "required": ["goal_id"],
            "additionalProperties": False,
        },
    },
    "builtin.action.list": {
        "function_name": "lg_schedule_list",
        "description": "Read permitted scheduled and unscheduled learning actions for calendar planning.",
        "parameters": {
            "type": "object",
            "properties": {
                "status": {"type": "string", "maxLength": 40},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            },
            "additionalProperties": False,
        },
    },
    "builtin.action.create": {
        "function_name": "lg_schedule_create",
        "description": "Create a user-owned scheduled learning action; it never alters a published roadmap action.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "description": {"type": "string", "maxLength": 4000},
                "action_type": {"type": "string", "maxLength": 48},
                "project_id": {"type": "string", "maxLength": 36},
                "goal_id": {"type": "string", "maxLength": 36},
                "graph_id": {"type": "string", "maxLength": 36},
                "node_id": {"type": "string", "maxLength": 36},
                "priority": {"type": "integer", "minimum": 0, "maximum": 100},
                "due_at": {"type": "string", "format": "date-time"},
            },
            "required": ["title"],
            "additionalProperties": False,
        },
    },
    "builtin.action.update": {
        "function_name": "lg_schedule_update",
        "description": "Update a permitted learning action or its due time. Published-roadmap actions only allow safe forward progress transitions.",
        "parameters": {
            "type": "object",
            "properties": {
                "action_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "description": {"type": "string", "maxLength": 4000},
                "status": {"type": "string", "enum": ["pending", "in_progress", "completed", "archived"]},
                "priority": {"type": "integer", "minimum": 0, "maximum": 100},
                "position": {"type": "integer", "minimum": 0},
                "due_at": {"type": "string", "format": "date-time"},
            },
            "required": ["action_id"],
            "additionalProperties": False,
        },
    },
    "builtin.learning.mastery.read": {
        "function_name": "lg_learning_mastery_read",
        "description": "Read evidence-backed mastery and review state. Browsing or imported files alone are never treated as mastery.",
        "parameters": {
            "type": "object",
            "properties": {
                "node_id": {"type": "string", "maxLength": 36},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            },
            "additionalProperties": False,
        },
    },
    "builtin.learning.evidence.record": {
        "function_name": "lg_learning_evidence_record",
        "description": "Record traceable user learning evidence as pending review, linked to an existing file, message, or correct exercise answer. This cannot directly grant mastery or accept evidence.",
        "parameters": {
            "type": "object",
            "properties": {
                "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "source_type": {"type": "string", "enum": ["conversation", "exercise", "file"]},
                "source_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "summary": {"type": "string", "minLength": 1, "maxLength": 4000},
                "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                "locator": {"type": "string", "maxLength": 255},
            },
            "required": ["node_id", "source_type", "source_id", "summary"],
            "additionalProperties": False,
        },
    },
    "builtin.usage.summary": {
        "function_name": "lg_usage_summary",
        "description": "Read persisted token and cost usage, keeping USD and CNY values distinct.",
        "parameters": {
            "type": "object",
            "properties": {
                "provider_id": {"type": "string", "maxLength": 80},
                "model_id": {"type": "string", "maxLength": 160},
                "feature": {"type": "string", "maxLength": 80},
            },
            "additionalProperties": False,
        },
    },
    "builtin.usage.budget.create": {
        "function_name": "lg_usage_budget_create",
        "description": "Create a workspace token-cost budget policy; usage history itself remains immutable.",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "provider_id": {"type": "string", "minLength": 1, "maxLength": 80},
                "model_id": {"type": "string", "minLength": 1, "maxLength": 160},
                "feature": {"type": "string", "minLength": 1, "maxLength": 80},
                "period": {
                    "type": "string",
                    "enum": ["calendar_day_utc", "calendar_month_utc"],
                },
                "soft_limit": {"type": "string"},
                "hard_limit": {"type": "string"},
                "currency": {"type": "string", "enum": ["CNY", "USD"]},
                "enabled": {"type": "boolean"},
            },
            "required": ["name", "provider_id", "model_id", "feature", "period", "currency"],
            "anyOf": [
                {"required": ["soft_limit"]},
                {"required": ["hard_limit"]},
            ],
            "additionalProperties": False,
        },
    },
    "builtin.usage.budget.update": {
        "function_name": "lg_usage_budget_update",
        "description": "Update an existing workspace token-cost budget policy; it cannot rewrite usage history.",
        "parameters": {
            "type": "object",
            "properties": {
                "policy_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "soft_limit": {"type": ["string", "null"]},
                "hard_limit": {"type": ["string", "null"]},
                "currency": {"type": "string", "enum": ["CNY", "USD"]},
                "enabled": {"type": "boolean"},
            },
            "required": ["policy_id", "name", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.announce_usage": {
        "function_name": "lg_skill_used",
        "description": (
            "Announce an inlined or activated Skill before using it. Skip this call after "
            "lg_skill_read, which already announced the Skill."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.list": {
        "function_name": "lg_skills_list",
        "description": "List every installed workspace Skill with its key, kind, enabled state, and origin.",
        "parameters": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    "builtin.skills.install": {
        "function_name": "lg_skill_install",
        "description": (
            "Install Agent Skills from GitHub or skills.sh — the server-side equivalent of "
            "`npx skills add <source> --skill <name>`. Accepts owner/repo, a github.com URL, "
            "a skills.sh URL, or a full `npx skills add …` command string. Content is fetched "
            "commit-pinned; no npx or shell runs. Installed skills start unauthorized until "
            "enabled via lg_skill_set_enabled or by the user."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "source": {"type": "string", "minLength": 3, "maxLength": 1000},
                "skill": {"type": "string", "maxLength": 120},
                "skill_key": {"type": "string", "maxLength": 80},
            },
            "required": ["source"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.create": {
        "function_name": "lg_skill_create",
        "description": (
            "Author a new Agent Skill package from SKILL.md content you write. The package "
            "is stored as workspace files only; scripts never run on the host. The new skill "
            "starts unauthorized until enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{1,79}$"},
                "name": {"type": "string", "maxLength": 160},
                "skill_md": {"type": "string", "minLength": 20, "maxLength": 100000},
                "files": {
                    "type": "array",
                    "maxItems": 20,
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "minLength": 1, "maxLength": 500},
                            "contents": {"type": "string", "maxLength": 200000},
                        },
                        "required": ["path", "contents"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["skill_key", "skill_md"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.read": {
        "function_name": "lg_skill_manage_read",
        "description": (
            "Read a Skill package file, including disabled non-official Skills. "
            "Omit path to list the package file tree."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "path": {"type": "string", "minLength": 1, "maxLength": 500},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.write_file": {
        "function_name": "lg_skill_write_file",
        "description": (
            "Create or overwrite one file inside an existing non-official Skill package "
            "(e.g. edit SKILL.md). Content changes invalidate the skill's authorization."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "path": {"type": "string", "minLength": 1, "maxLength": 500},
                "contents": {"type": "string", "maxLength": 500000},
            },
            "required": ["skill_key", "path", "contents"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.set_enabled": {
        "function_name": "lg_skill_set_enabled",
        "description": (
            "Enable (grant durable authorization) or disable (revoke) an installed Skill. "
            "Enabling injects the skill into future Agent turns; the action is audited."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "enabled": {"type": "boolean"},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["skill_key", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.delete.request": {
        "function_name": "lg_skill_delete_request",
        "description": (
            "Request permanent deletion of a non-official workspace Skill. "
            "This never deletes by itself: the user must complete the hard-coded "
            "second confirmation and password check in the trusted UI."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.list": {
        "function_name": "lg_mcp_list",
        "description": "List registered MCP servers with transport, endpoint, enabled state, and discovered tools.",
        "parameters": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    "builtin.mcp.register": {
        "function_name": "lg_mcp_register",
        "description": (
            "Register a remote Streamable HTTP MCP server and probe its capabilities. "
            "Servers needing credentials must be configured by the user in the Extension "
            "Center — never pass secrets here. The server starts unauthorized until enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "endpoint_url": {"type": "string", "minLength": 8, "maxLength": 1000},
                "server_key": {"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,79}$"},
                "requested_tools": {
                    "type": "array",
                    "maxItems": 40,
                    "items": {"type": "string", "minLength": 1, "maxLength": 128},
                },
            },
            "required": ["name", "endpoint_url"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.update": {
        "function_name": "lg_mcp_update",
        "description": (
            "Update a registered MCP server's display name, endpoint, requested tools, "
            "or execution limits. Credentials cannot be read or supplied through this tool. "
            "A security-relevant change revokes the current authorization until re-enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "server": {
                    "type": "string",
                    "minLength": 2,
                    "maxLength": 80,
                    "description": "server_key or server id",
                },
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "endpoint_url": {"type": "string", "minLength": 8, "maxLength": 1000},
                "requested_tools": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": {"type": "string", "minLength": 1, "maxLength": 128},
                },
                "timeout_ms": {"type": "integer", "minimum": 100, "maximum": 30000},
                "max_input_bytes": {
                    "type": "integer",
                    "minimum": 1024,
                    "maximum": 262144,
                },
                "max_result_bytes": {
                    "type": "integer",
                    "minimum": 1024,
                    "maximum": 1048576,
                },
                "max_concurrency": {"type": "integer", "minimum": 1, "maximum": 2147483647},
            },
            "required": ["server"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.set_enabled": {
        "function_name": "lg_mcp_set_enabled",
        "description": (
            "Enable (durable authorization + agent auto-invoke) or disable (revoke) a "
            "registered MCP server. Enabling refreshes its capability snapshot first."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "minLength": 2, "maxLength": 80,
                            "description": "server_key or server id"},
                "enabled": {"type": "boolean"},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["server", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.delete": {
        "function_name": "lg_mcp_delete",
        "description": "Permanently delete a registered MCP server, its credentials, snapshots, and grants.",
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "minLength": 2, "maxLength": 80},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["server"],
            "additionalProperties": False,
        },
    },
}

# Localized catalog text stays separate from model-facing descriptions.
BUILTIN_TOOL_DESCRIPTION_ZH: dict[str, str] = {
    "builtin.review.list_due": "读取当前到期的 LearnGraph 复习节点。",
    "builtin.graph.read": "读取已授权的目标图谱，并按标签或描述检索匹配的节点。",
    "builtin.graph.cover.read": "读取已授权图谱的当前封面及可用封面模式。",
    "builtin.graph.cover.update": "为已授权图谱选择生成封面、模板封面、图片封面、安全静态 SVG 封面，或走两阶段 AI 生成（先拟草案、确认后再生成矢量/位图封面）。",
    "builtin.graph.update_candidate_node": "更新候选图谱修订中的一个节点。已发布的图谱不可变，必须通过经审核的提案修改。",
    "builtin.roadmap.read": "按路线图 ID 或 Goal 的最新路线图读取已授权路线图。",
    "builtin.roadmap.replan": "基于 Goal 当前的图谱与已验证的学习事实，创建新的可审核路线图草稿。不会直接发布路线图。",
    "builtin.action.list": "读取已授权的已排程与未排程学习动作，用于日历规划。",
    "builtin.action.create": "创建用户拥有的已排程学习动作；不会改动已发布路线图中的动作。",
    "builtin.action.update": "更新已授权的学习动作或其截止时间。已发布路线图中的动作仅允许安全的向前推进状态转换。",
    "builtin.learning.mastery.read": "读取有证据支撑的掌握度与复习状态。仅浏览或导入文件不会被计为掌握。",
    "builtin.learning.evidence.record": "将可溯源的用户学习证据记录为待审核，并关联到既有文件、消息或正确答题。此操作不能直接授予掌握度或采纳证据。",
    "builtin.usage.summary": "读取已持久化的 Token 与成本用量，保持美元与人民币数值各自独立。",
    "builtin.usage.budget.create": "创建工作区 Token 成本预算策略；用量历史本身保持不可变。",
    "builtin.usage.budget.update": "更新既有工作区 Token 成本预算策略；不能改写用量历史。",
    "builtin.skills.announce_usage": "声明使用已内联或激活的技能。lg_skill_read 已自动声明，读过后跳过本工具。",
    "builtin.skills.list": "列出工作区已安装的全部 Skill，包含 key、类型、启用状态与来源。",
    "builtin.skills.install": "从 GitHub 或 skills.sh 安装 Agent Skill —— 等价于 `npx skills add <source> --skill <name>` 的服务端实现。接受 owner/repo、github.com URL、skills.sh URL 或完整 `npx skills add …` 命令字符串。内容按固定 commit 拉取，不运行 npx 或 shell。安装后初始为未授权，需通过 lg_skill_set_enabled 或用户启用。",
    "builtin.skills.create": "用你编写的 SKILL.md 内容创建新的 Agent Skill 包。包仅以工作区文件形式存储，脚本从不在宿主执行。新 skill 初始为未授权，启用后生效。",
    "builtin.skills.read": "读取 Skill 包文件，含被禁用的非官方 Skill。省略 path 时列出包文件树。",
    "builtin.skills.write_file": "在既有非官方 Skill 包内创建或覆盖单个文件（例如编辑 SKILL.md）。内容变更会使其授权失效。",
    "builtin.skills.set_enabled": "启用（授予持久授权）或禁用（撤销）已安装的 Skill。启用会将 skill 注入后续 Agent 轮次；该操作会被审计。",
    "builtin.skills.delete.request": "请求永久删除某个非官方工作区 Skill。此操作本身不会直接删除：用户必须在可信 UI 中完成硬编码的二次确认与密码校验。",
    "builtin.mcp.list": "列出已登记的 MCP Server，包含传输方式、endpoint、启用状态与发现的工具。",
    "builtin.mcp.register": "登记远程 Streamable HTTP MCP Server 并探测其能力。需要凭据的 Server 必须由用户在扩展中心配置——切勿通过此工具传递密钥。Server 初始为未授权，启用后生效。",
    "builtin.mcp.update": "更新已登记 MCP Server 的显示名、endpoint、请求工具或执行限制。凭据无法通过此工具读取或提交。安全相关变更会撤销当前授权，直到重新启用。",
    "builtin.mcp.set_enabled": "启用（持久授权 + Agent 自动调用）或禁用（撤销）已登记的 MCP Server。启用前会先刷新其能力快照。",
    "builtin.mcp.delete": "永久删除已登记的 MCP Server 及其凭据、快照与授权记录。",
}
