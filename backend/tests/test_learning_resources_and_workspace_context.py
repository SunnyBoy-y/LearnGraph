from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.domain.models import (
    AnswerRecord,
    Base,
    Exercise,
    FileRecord,
    FileTextChunk,
    Goal,
    Graph,
    GraphNode,
    SourceRecord,
    Workspace,
)
from app.domain.schemas.chat import (
    MessageCreateRequest,
    WorkspaceActiveResource,
    WorkspaceContextSnapshot,
    WorkspaceOpenResource,
    WorkspacePinnedReference,
    WorkspaceSelectionSnapshot,
)
from app.domain.schemas.node_resources import (
    MaterialReadingStateUpdateRequest,
    NodeResourceLinkCreateRequest,
    NodeResourceLinkUpdateRequest,
)
from app.services.chat import ChatService
from app.services.learning_resource_tools import execute_resource_tool
from app.services.node_resources import MaterialReadingService, NodeResourceService


@pytest.fixture()
def db_and_workspace():
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    db = SessionLocal()
    ws = Workspace(id="ws-test", owner_user_id="u1", name="Test Workspace")
    db.add(ws)
    db.commit()
    try:
        yield db, ws.id
    finally:
        db.close()
        engine.dispose()


def _seed_graph_and_resources(db, workspace_id: str):
    goal = Goal(workspace_id=workspace_id, title="六级冲刺", raw_prompt="六级冲刺")
    db.add(goal)
    db.flush()
    graph = Graph(workspace_id=workspace_id, goal_id=goal.id, title="大学英语六级冲刺")
    db.add(graph)
    db.flush()
    node = GraphNode(
        workspace_id=workspace_id,
        graph_id=graph.id,
        label="写作与翻译急救模板（30%）",
        node_type="concept",
        mastery_stars=2.25,
    )
    db.add(node)
    file_rec = FileRecord(
        workspace_id=workspace_id,
        original_name="六级写作与翻译复习讲义.pdf",
        mime_type="application/pdf",
        size_bytes=204800,
        object_key="test/cet6-guide.pdf",
        sha256="a" * 64,
    )
    db.add(file_rec)
    db.flush()
    chunk = FileTextChunk(
        workspace_id=workspace_id,
        file_id=file_rec.id,
        ordinal=0,
        locator="page:12",
        locator_json={"page": 12},
        section_path=["写作急救", "三段式议论文模板"],
        content="三段式议论文模板：第一段现象引出，第二段双角度论证，第三段总结呼吁。",
        content_hash="b" * 64,
    )
    db.add(chunk)
    src = SourceRecord(
        workspace_id=workspace_id,
        provider_id="web_fetch",
        source_url="https://example.com/cet6-writing",
        final_url="https://example.com/cet6-writing",
        title="英语议论文写作指南",
        content="论点与论据组织方法详解...",
        content_hash="c" * 64,
        authorized_domain="example.com",
    )
    db.add(src)
    ex1 = Exercise(
        workspace_id=workspace_id,
        node_id=node.id,
        prompt="完成一篇三段式议论文提纲",
        answer_key="现象-双角度-总结",
    )
    ex2 = Exercise(
        workspace_id=workspace_id,
        node_id=node.id,
        prompt="切分长难句翻译",
        answer_key="先找主谓宾",
    )
    db.add_all([ex1, ex2])
    db.flush()
    db.add(
        AnswerRecord(
            workspace_id=workspace_id,
            exercise_id=ex1.id,
            answer="提纲完成",
            is_correct=True,
            feedback="结构完整",
        )
    )
    db.commit()
    return graph, node, file_rec, src


def test_node_resources_reading_state_and_progress_separation(db_and_workspace):
    db_session, workspace_id = db_and_workspace
    graph, node, file_rec, src = _seed_graph_and_resources(db_session, workspace_id)
    node_svc = NodeResourceService(db_session, workspace_id, user_id="u1")
    reading_svc = MaterialReadingService(db_session, workspace_id, user_id="u1")

    linked_file = node_svc.link_resource(
        node.id,
        NodeResourceLinkCreateRequest(
            resource_kind="file",
            file_id=file_rec.id,
            locator="page:12",
            page_start=12,
            page_end=18,
            fragment_label="第 12–18 页 · 三段式议论文模板",
            relation_type="core",
            reason="核心写作模板讲解",
            source="user",
            status="confirmed",
        ),
        graph_id=graph.id,
    )
    linked_src = node_svc.link_resource(
        node.id,
        NodeResourceLinkCreateRequest(
            resource_kind="source",
            source_id=src.id,
            relation_type="supplement",
            reason="补充论证逻辑",
            source="ai",
            status="candidate",
            relevance_score=0.88,
        ),
        graph_id=graph.id,
    )
    assert linked_file.resource_kind == "file"
    assert linked_src.status == "candidate"

    # Reading progress updates independently of mastery_stars.
    state = reading_svc.upsert_state(
        "file",
        file_rec.id,
        MaterialReadingStateUpdateRequest(
            last_location={"page": 14, "total_pages": 20},
            visited_unit="page:14",
            total_units=20,
        ),
    )
    assert state.last_location["page"] == 14
    assert state.visited_units == 1
    assert state.reading_progress == 0.05

    reading_svc.upsert_state(
        "file",
        file_rec.id,
        MaterialReadingStateUpdateRequest(
            last_location={"page": 15, "total_pages": 20},
            total_units=20,
            reading_progress=0.8,
        ),
    )
    db_session.commit()

    listing = node_svc.list_for_node(node.id, graph_id=graph.id)
    assert len(listing.items) == 2
    assert listing.items[0].status == "confirmed"
    assert listing.items[0].reading_progress == 0.8
    # Mastery (2.25/5 = 45%) and practice (1/2 = 50%) remain distinct from reading progress (40% avg across 2 resources).
    assert listing.progress.mastery_progress == 45
    assert listing.progress.practice_progress == 50
    assert listing.progress.reading_progress == 40
    assert listing.progress.has_linked_resources is True

    # Reverse lookup from file + page 14 matches the node!
    reverse_nodes = node_svc.list_nodes_for_resource("file", file_rec.id, page=14)
    assert len(reverse_nodes) == 1
    assert reverse_nodes[0].node_id == node.id
    assert reverse_nodes[0].matches_location is True

    # Confirm AI candidate link
    updated = node_svc.update_link(
        node.id,
        linked_src.link_id,
        NodeResourceLinkUpdateRequest(resource_kind="source", status="confirmed"),
        graph_id=graph.id,
    )
    assert updated.status == "confirmed"

    # Unlink does not delete underlying file
    node_svc.unlink_resource(node.id, linked_file.link_id, resource_kind="file", graph_id=graph.id)
    assert db_session.get(FileRecord, file_rec.id) is not None


def test_agent_resource_tools_and_workspace_context_formatting(db_and_workspace):
    db_session, workspace_id = db_and_workspace
    graph, node, file_rec, _src = _seed_graph_and_resources(db_session, workspace_id)

    search_res = execute_resource_tool(
        db=db_session,
        workspace_id=workspace_id,
        user_id="u1",
        name="resource_search",
        arguments={"query": "三段式"},
    )
    assert search_res["ok"] is True
    assert len(search_res["fragments"]) == 1

    read_res = execute_resource_tool(
        db=db_session,
        workspace_id=workspace_id,
        user_id="u1",
        name="resource_read",
        arguments={"resource_kind": "file", "resource_id": file_rec.id, "page": 12},
    )
    assert read_res["ok"] is True
    assert "三段式议论文模板" in read_res["chunks"][0]["content"]

    link_res = execute_resource_tool(
        db=db_session,
        workspace_id=workspace_id,
        user_id="u1",
        name="resource_link_node",
        arguments={
            "node_id": node.id,
            "resource_kind": "file",
            "resource_id": file_rec.id,
            "page_start": 12,
            "page_end": 18,
            "reason": "AI 自动识别相关讲义页码",
            "status": "candidate",
        },
    )
    assert link_res["ok"] is True
    assert link_res["link"]["status"] == "candidate"

    open_res = execute_resource_tool(
        db=db_session,
        workspace_id=workspace_id,
        user_id="u1",
        name="resource_open",
        arguments={"file_id": file_rec.id, "page": 12, "highlight_text": "三段式"},
    )
    assert open_res["ok"] is True
    assert open_res["action"] == "open_resource"
    assert open_res["page"] == 12

    req = MessageCreateRequest(
        content="这一页在讲什么？",
        workspace_context=WorkspaceContextSnapshot(
            active_tab_kind="file",
            active_resource=WorkspaceActiveResource(
                kind="file",
                id=file_rec.id,
                title=file_rec.original_name,
                location={"page": 12, "total_pages": 40},
            ),
            selection=WorkspaceSelectionSnapshot(
                resource_id=file_rec.id,
                title=file_rec.original_name,
                text="三段式议论文模板",
                location={"page": 12},
            ),
            pinned_references=[
                WorkspacePinnedReference(
                    kind="file",
                    resource_id=file_rec.id,
                    title=file_rec.original_name,
                    location={"page": 12},
                    selected_text="第一段现象引出",
                )
            ],
        ),
    )
    formatted = ChatService._format_workspace_context(None, req.workspace_context)
    assert "用户显式固定引用" in formatted
    assert "第 12/40 页" in formatted
    assert "第一段现象引出" in formatted
    assert "不强制限定对话范围" in formatted

    long_path_id = "path:87c50b9e-9d25-47e7-8823-8ebffd4a90ab:" + ("a" * 300)
    long_req = MessageCreateRequest(
        content="当前有哪些 git 记录",
        workspace_context=WorkspaceContextSnapshot(
            active_tab_kind="learning",
            open_resources=[
                WorkspaceOpenResource(kind="file", id=long_path_id, title="L2-寝室检查优秀记录+1分.png"),
            ],
            active_resource=WorkspaceActiveResource(
                kind="file",
                id=long_path_id,
                title="L2-寝室检查优秀记录+1分.png",
            ),
            selection=WorkspaceSelectionSnapshot(
                resource_id=long_path_id,
                title="L2-寝室检查优秀记录+1分.png",
                text="片段",
            ),
            pinned_references=[
                WorkspacePinnedReference(
                    kind="file",
                    resource_id=long_path_id,
                    title="L2-寝室检查优秀记录+1分.png",
                )
            ],
        ),
    )
    assert long_req.workspace_context is not None
    assert long_req.workspace_context.open_resources[0].id == long_path_id
