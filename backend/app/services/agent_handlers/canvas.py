from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from sqlalchemy import or_, select

from app.core.errors import AppError
from app.domain.models import (
    Message,
    MessagePartRecord,
    MessageVersion,
)

if TYPE_CHECKING:
    from app.services.agent_runtime import AgentToolRuntime


def _read_chart(db, workspace_id: str, session_id: str, chart_id: str, node_id: str) -> dict:
    # Only read the active version of a saved answer in the authorized conversation.
    part = db.scalar(select(MessagePartRecord).join(
        MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id,
    ).join(Message, Message.id == MessageVersion.message_id).where(
        Message.workspace_id == workspace_id, Message.session_id == session_id, Message.role == "assistant",
        MessageVersion.workspace_id == workspace_id, MessageVersion.version == Message.version,
        MessagePartRecord.workspace_id == workspace_id, MessagePartRecord.status == "completed",
        MessagePartRecord.part_type.in_(["chart", "ui"]),
        or_(MessagePartRecord.id == chart_id,
            (MessagePartRecord.part_type == "chart") & (MessagePartRecord.data["chart_id"].as_string() == chart_id)),
    ).limit(1)) if session_id and chart_id else None
    missing = AppError(404, "chart_not_found", "Completed chart not found in this conversation")
    if part is None or not isinstance(part.data, dict):
        raise missing
    data = part.data
    if part.part_type == "chart" and not node_id:
        return {**data, "data_verified": False, "data_kind": data.get("data_kind") or "unverified"}
    if data.get("state") != "completed" or data.get("preview"):
        raise missing
    if data.get("component") == "document":
        blocks = [b for b in data.get("blocks", []) if b.get("type") == "chart"
                  and b.get("state", "completed") == "completed" and (not node_id or b.get("id") == node_id)]
        if len(blocks) > 1:
            raise AppError(422, "chart_node_required", "Specify the chart node_id from the document")
        if not blocks or not isinstance(blocks[0].get("visual"), dict):
            raise missing
        node_id, data = blocks[0]["id"], blocks[0]["visual"]
    elif data.get("component") != "chart" or node_id:
        raise missing
    props, rows = data.get("props", {}), data.get("rows", [])
    if not rows or not props.get("columns"):
        raise missing
    return {
        "chart_id": part.id, "node_id": node_id or None, "chart_type": props.get("chart_type") or "line",
        "title": props.get("title", ""), "labels": [row["label"] for row in rows],
        "series": [{"name": col["label"], "values": [row["values"].get(col["key"]) for row in rows]}
                   for col in props["columns"]],
        "unit": props.get("unit", ""), "source_note": props.get("source_note", ""),
        "time_range": props.get("time_range", ""), "data_kind": props.get("data_kind") or "unverified",
        "data_verified": False,
    }


def chart(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
    *, chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    if name == "read_chart":
        chart_id = str(arguments.get("chart_id") or "").strip()
        node_id = str(arguments.get("node_id") or "").strip()
        data = _read_chart(runtime.extensions.db, runtime.workspace_id, chat_session_id, chart_id, node_id)
        return runtime._success(
            data,
            {"tool": name, "chart_id": chart_id},
            [],
        )

    chart_type = str(arguments.get("type") or "").strip()
    title = str(arguments.get("title") or "").strip()
    labels = arguments.get("labels")
    raw_series = arguments.get("series")
    if (
        chart_type not in {"pie", "line", "bar"}
        or not title
        or not isinstance(labels, list)
        or not labels
        or len(labels) > 100
        or not isinstance(raw_series, list)
        or not raw_series
        or len(raw_series) > 8
    ):
        raise AppError(
            422,
            "invalid_chart_data",
            "Chart type, title, labels, and series are required",
        )
    clean_labels = [str(item)[:160] for item in labels]
    palette = [
        "#4F46E5",
        "#0EA5E9",
        "#10B981",
        "#F59E0B",
        "#EF4444",
        "#8B5CF6",
        "#EC4899",
        "#64748B",
    ]
    clean_series: list[dict[str, Any]] = []
    for index, item in enumerate(raw_series):
        if not isinstance(item, dict):
            raise AppError(422, "invalid_chart_data", "Each series must be an object")
        values = item.get("values")
        if not isinstance(values, list) or len(values) != len(clean_labels):
            raise AppError(
                422,
                "invalid_chart_data",
                "Every series must have exactly one numeric value per label",
            )
        if any(
            not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(float(value))
            for value in values
        ):
            raise AppError(
                422,
                "invalid_chart_data",
                "Chart values must be finite numbers",
            )
        color = str(item.get("color") or palette[index % len(palette)])
        if (
            len(color) != 7
            or not color.startswith("#")
            or any(character not in "0123456789abcdefABCDEF" for character in color[1:])
        ):
            raise AppError(
                422,
                "invalid_chart_color",
                "Chart colors must use #RRGGBB format",
            )
        clean_series.append(
            {
                "name": str(item.get("name") or f"Series {index + 1}")[:120],
                "values": [float(value) for value in values],
                "color": color.upper(),
            }
        )
    if chart_type == "pie" and len(clean_series) != 1:
        raise AppError(
            422,
            "invalid_chart_data",
            "Pie charts require exactly one series",
        )
    extrema = [value for series in clean_series for value in series["values"]]
    summary = (
        f"{title}: {len(clean_labels)} categories, {len(clean_series)} series; "
        f"minimum {min(extrema):g}, maximum {max(extrema):g}."
    )
    sources: list[dict[str, str]] = []
    raw_sources = arguments.get("sources")
    if raw_sources is not None:
        if not isinstance(raw_sources, list) or len(raw_sources) > 8:
            raise AppError(
                422,
                "invalid_chart_sources",
                "sources must be an array of at most 8 items",
            )
        for item in raw_sources:
            if not isinstance(item, dict):
                raise AppError(422, "invalid_chart_sources", "sources items must be objects")
            source_title = str(item.get("title") or "").strip()
            source_url = str(item.get("url") or "").strip()
            if not source_title or not source_url:
                raise AppError(
                    422,
                    "invalid_chart_sources",
                    "every source needs title and url",
                )
            entry: dict[str, str] = {"title": source_title[:240], "url": source_url[:1000]}
            note = item.get("note")
            if isinstance(note, str) and note.strip():
                entry["note"] = note.strip()[:500]
            sources.append(entry)
    data_kind = arguments.get("data_kind", "unverified")
    if data_kind not in ("provided", "example", "unverified"):
        raise AppError(422, "invalid_chart_data", "Invalid chart origin")
    data = {
        "chart_id": str(uuid4()),
        "chart_type": chart_type,
        "title": title[:240],
        "labels": clean_labels,
        "series": clean_series,
        "show_legend": bool(arguments.get("show_legend", True)),
        "show_values": bool(arguments.get("show_values", False)),
        "summary": summary,
        "source": "agent_structured_data",
        "sources": sources,
        "data_kind": data_kind,
        "source_note": str(arguments.get("source_note") or "").strip()[:500],
        "time_range": str(arguments.get("time_range") or "").strip()[:120],
        "unit": str(arguments.get("unit") or "").strip()[:48],
        "data_verified": False,
    }
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="agent.chart.create",
        resource_type="chart",
        resource_id=data["chart_id"],
        details={
            "chart_type": chart_type,
            "category_count": len(clean_labels),
            "series_count": len(clean_series),
        },
    )
    runtime.extensions.db.commit()
    return runtime._success(
        data,
        {
            "tool": name,
            "chart_id": data["chart_id"],
            "artifact": {
                "type": "chart",
                "status": "completed",
                "data": data,
            },
        },
        [],
    )


def _emit_custom_component_part(
    runtime: AgentToolRuntime,
    *,
    component_type: str,
    props: dict[str, Any],
    component_id: str | None,
    allowed_events: list[str] | None,
    schema_version: str,
) -> dict[str, Any]:
    """Publish an authorized custom (third-party) trusted component.

    Resolves the registered plugin by ``component_id`` (passed as
    ``component_type``), requires a current, authorized manifest, and
    validates ``props`` against the manifest's ``data_schema`` via
    ``ComponentService.create_artifact``. The isolated browser renderer
    is not configured, so the result is delivered as a safe
    ``sandbox_artifact`` downgrade (runtime_status=unavailable); no
    untrusted code enters the host DOM.
    """
    from app.domain.models import PluginRecord
    from app.domain.schemas.components import ComponentArtifactRequest
    from app.repositories.domain import PluginRepository

    service = runtime._component_service()
    plugins = PluginRepository(runtime.extensions.db, runtime.workspace_id)
    plugin = runtime.extensions.db.scalar(plugins.query().where(PluginRecord.plugin_key == component_type))
    if plugin is None or plugin.plugin_type != "trusted_component":
        raise AppError(
            422,
            "canvas_component_type_unsupported",
            f"Component type '{component_type}' is not a registered "
            "trusted component in this workspace; register and authorize "
            "its Manifest first.",
        )
    manifest = service.manifests.current(plugin)
    if manifest is None:
        raise AppError(
            409,
            "component_manifest_required",
            "The component has no current manifest",
        )
    # create_artifact re-checks enablement, authorization, schema and
    # records the audit entry. It raises on stale authorization.
    artifact = service.create_artifact(
        plugin.id,
        ComponentArtifactRequest(
            manifest_version_id=manifest.id,
            data=props,
        ),
    )
    events = allowed_events
    if events is None:
        events = ["submit"]
    cleaned_events: list[str] = []
    for event in events:
        if isinstance(event, str) and event and event not in cleaned_events:
            cleaned_events.append(event[:80])
    data = {
        "component_type": component_type,
        "component_id": component_id or f"{component_type}_{manifest.version}",
        "schema_version": (schema_version or manifest.version)[:32],
        "props": props,
        "allowed_events": cleaned_events[:10],
        "delivery_mode": artifact.delivery_mode,
        "runtime_status": artifact.runtime_status,
        "manifest_version_id": artifact.manifest_version_id,
        "sandbox_executed": artifact.sandbox_executed,
    }
    if artifact.sandbox_artifact is not None:
        data["sandbox_artifact"] = artifact.sandbox_artifact
    title = props.get("title") or props.get("name") or component_type
    return {
        "type": "component",
        "status": "completed",
        "content": str(title)[:500],
        "data": data,
    }


def execute(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
    assistant_version_id: str | None = None,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    from app.services.canvas_cards import (
        build_magic_card_part,
        build_trusted_component_part,
        get_render_contract,
    )

    if name == "canvas_get_render_contract":
        contract = get_render_contract(arguments if isinstance(arguments, dict) else None)
        from app.services import desktop_shell

        contract["runtime"] = (
            "desktop_native"
            if desktop_shell.enabled(runtime)
            else ("docker_sandbox" if runtime.sandbox is not None and runtime.sandbox_authorized else "web")
        )
        return runtime._success(
            contract,
            {
                "canvas": True,
                "tool": name,
                "slot": contract.get("slot"),
                "available_width": contract.get("available_width"),
            },
            [],
        )
    if name == "canvas_emit_trusted_component":
        from app.services.canvas_cards import CHANNEL_A_TYPES
        from app.services.components import BUILTIN_COMPONENT_IDS

        component_type = arguments.get("component_type")
        props = arguments.get("props")
        if not isinstance(component_type, str) or not component_type:
            raise AppError(422, "invalid_tool_arguments", "component_type is required")
        if not isinstance(props, dict):
            raise AppError(422, "invalid_tool_arguments", "props must be an object")
        if (
            component_type == "weather_card"
            and assistant_version_id
            and getattr(runtime, "db", None) is not None
        ):
            from sqlalchemy import select

            from app.domain.models import MessagePartRecord

            existing_widgets = runtime.db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.message_version_id == assistant_version_id,
                    MessagePartRecord.part_type == "widget",
                )
            ).all()
            if any(
                isinstance(item.data, dict)
                and item.data.get("widget") == "card.service"
                and isinstance(item.data.get("snapshot"), dict)
                and item.data["snapshot"].get("kind") == "weather"
                for item in existing_widgets
            ):
                return runtime._success(
                    {
                        "shown": True,
                        "deduplicated": True,
                        "reason": "native_weather_card_already_rendered",
                    },
                    {"canvas": True, "tool": name, "deduplicated": True},
                    [],
                )
        allowed_events = arguments.get("allowed_events")
        if allowed_events is not None and not isinstance(allowed_events, list):
            raise AppError(422, "invalid_tool_arguments", "allowed_events must be an array")

        is_builtin = component_type in CHANNEL_A_TYPES and component_type in BUILTIN_COMPONENT_IDS
        if is_builtin:
            part = build_trusted_component_part(
                component_type=component_type,
                props=props,
                component_id=arguments.get("component_id")
                if isinstance(arguments.get("component_id"), str)
                else None,
                allowed_events=[str(item) for item in allowed_events]
                if isinstance(allowed_events, list)
                else None,
                schema_version=arguments.get("schema_version")
                if isinstance(arguments.get("schema_version"), str)
                else "1.0",
            )
        else:
            # Custom third-party component: resolve the authorized manifest
            # in this workspace and validate props against its data_schema.
            # The isolated browser renderer is not configured, so the
            # artifact is delivered as a safe sandbox_artifact downgrade.
            part = _emit_custom_component_part(
                runtime,
                component_type=component_type,
                props=props,
                component_id=arguments.get("component_id")
                if isinstance(arguments.get("component_id"), str)
                else None,
                allowed_events=[str(item) for item in allowed_events]
                if isinstance(allowed_events, list)
                else None,
                schema_version=arguments.get("schema_version")
                if isinstance(arguments.get("schema_version"), str)
                else "1.0",
            )
        runtime.audit.record(
            actor_id=runtime.actor_id,
            action="canvas.emit_trusted_component",
            resource_type="chat_session",
            resource_id=chat_session_id,
            details={
                "component_type": component_type,
                "component_id": (part.get("data") or {}).get("component_id"),
                "custom_component": not is_builtin,
            },
        )
        runtime.extensions.db.commit()
        return runtime._success(
            {
                "published": True,
                "channel": "declarative" if is_builtin else "sandbox_artifact",
                "component_type": component_type,
                "part_type": "component",
                "component_id": (part.get("data") or {}).get("component_id"),
                "runtime_status": (
                    "builtin_registry_validated"
                    if is_builtin
                    else (part.get("data") or {}).get("runtime_status")
                ),
            },
            {
                "canvas": True,
                "tool": name,
                "artifact": part,
            },
            [],
        )
    if name == "canvas_emit_magic_card":
        title = arguments.get("title")
        if not isinstance(title, str) or not title.strip():
            raise AppError(422, "invalid_tool_arguments", "title is required")
        scope: dict[str, Any] = {}
        if isinstance(arguments.get("goal_id"), str):
            scope["goal_id"] = arguments["goal_id"]
        if isinstance(arguments.get("node_id"), str):
            scope["node_id"] = arguments["node_id"]
        part = build_magic_card_part(
            title=title.strip(),
            fallback_text=arguments.get("fallback_text")
            if isinstance(arguments.get("fallback_text"), str)
            else None,
            card_id=arguments.get("card_id") if isinstance(arguments.get("card_id"), str) else None,
            version=int(arguments.get("version") or 1),
            preferred_height=int(arguments["preferred_height"])
            if isinstance(arguments.get("preferred_height"), int)
            else None,
            max_height=int(arguments["max_height"]) if isinstance(arguments.get("max_height"), int) else None,
            height_mode=arguments.get("height_mode")
            if isinstance(arguments.get("height_mode"), str)
            else None,
            aspect_ratio=arguments.get("aspect_ratio")
            if isinstance(arguments.get("aspect_ratio"), str)
            else None,
            preview_html=arguments.get("preview_html")
            if isinstance(arguments.get("preview_html"), str)
            else None,
            display_mode=arguments.get("display_mode")
            if isinstance(arguments.get("display_mode"), str)
            else None,
            scope=scope or None,
        )
        card_data = part.get("data") or {}
        runtime.audit.record(
            actor_id=runtime.actor_id,
            action="canvas.emit_magic_card",
            resource_type="chat_session",
            resource_id=chat_session_id,
            details={
                "card_id": card_data.get("card_id"),
                "card_instance_id": card_data.get("card_instance_id"),
                "status": card_data.get("status"),
            },
        )
        runtime.extensions.db.commit()
        return runtime._success(
            {
                "published": True,
                "channel": "sandboxed_html_preview",
                "runtime_available": card_data.get("status") == "ready",
                "runtime": card_data.get("runtime"),
                "part_type": "magic_card",
                "card_instance_id": card_data.get("card_instance_id"),
                "status": card_data.get("status"),
                "reason": card_data.get("reason"),
            },
            {
                "canvas": True,
                "tool": name,
                "artifact": part,
            },
            [],
        )
    if name == "artifact_publish_card":
        card_id = arguments.get("card_id")
        if not isinstance(card_id, str) or not card_id.strip():
            raise AppError(422, "invalid_tool_arguments", "card_id is required")
        release_notes = arguments.get("release_notes")
        if not isinstance(release_notes, str):
            release_notes = ""
        from app.domain.models import Workspace
        from app.services.artifact_cards import ArtifactCardService

        db = runtime.extensions.db
        workspace = db.get(Workspace, runtime.workspace_id)
        tenant_id = workspace.tenant_id if workspace is not None else "local-tenant"
        version = ArtifactCardService(db, runtime.workspace_id, tenant_id).publish_version(
            card_id.strip(),
            release_notes=release_notes.strip(),
            actor_id=runtime.actor_id,
            publish_source="agent",
        )
        runtime.audit.record(
            actor_id=runtime.actor_id,
            action="canvas.publish_card",
            resource_type="artifact_card_version",
            resource_id=version.id,
            details={
                "card_id": card_id.strip(),
                "version": version.version,
                "chat_session_id": chat_session_id,
            },
        )
        db.commit()
        return runtime._success(
            {
                "published": True,
                "card_id": card_id.strip(),
                "version": version.version,
                "status": "published",
                "note": (
                    "The card draft is now frozen as this version in the "
                    "artifacts page. Further draft edits will not change it; "
                    "publish again to create a newer version."
                ),
            },
            {
                "canvas": True,
                "tool": name,
                "card_version": version.version,
            },
            [],
        )
    return runtime._failure("unknown_canvas_tool", f"Unknown canvas tool {name}")
