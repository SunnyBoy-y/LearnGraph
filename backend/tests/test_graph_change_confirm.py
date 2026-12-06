"""Regression: confirming a reviewed graph must survive foreign-key enforcement.

The confirm transaction creates both the node rows and each node's
learning-package eligibility guard row. The guard references
``graph_nodes(id)``/``graphs(id)`` and the two mappers declare no relationship,
so the ORM ordered them by ``module.ClassName`` and emitted the guard's INSERT
first -- SQLite rejected it (``PRAGMA foreign_keys=ON``) and the whole confirm
rolled back with ``FOREIGN KEY constraint failed``, leaving the proposal stuck at
``proposed``. The ordering is now explicit in ``GraphNodeRepository.add``.

These tests intentionally enable ``foreign_keys`` the way
``app.core.database._configure_sqlite_connection`` does in production: a test
harness without FK enforcement cannot see this class of bug at all.
"""
from __future__ import annotations

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
from app.domain.learning_package_models import LearningEligibility
from app.domain.models import (
    ChatSession,
    FileRecord,
    FileReference,
    FileTextChunk,
    Goal,
    Graph,
    GraphChangeSet,
    GraphEdge,
    GraphNode,
    Message,
    Workspace,
)
from app.domain.schemas.goals import CandidateGraphRequest, CandidateGraphStreamRequest
from app.domain.schemas.graphs import ModelConversationGraphProposal
from app.repositories.domain import GraphNodeRepository
from app.services.goals import GoalService
from app.services.graph_changes import GraphChangeSetService
from app.services.learning_materials import LearningMaterialReader
from app.services.study_guidance import study_route

PROPOSAL = {
    "graph_title": "确认链路回归",
    "summary": "三节点最小提案：单根加两层 contains，专门守住确认路径上的外键写入顺序。",
    "nodes": [
        {
            "ref": "R",
            "change": "add",
            "label": "根主题",
            "description": "图谱的唯一根节点。",
            "node_type": "root",
            "rationale": "create 提案必须恰好一个根。",
        },
        {
            "ref": "A",
            "change": "add",
            "label": "一级板块",
            "description": "挂在根下的一级知识板块。",
            "node_type": "concept",
            "rationale": "构成主干。",
        },
        {
            "ref": "B",
            "change": "add",
            "label": "二级知识点",
            "description": "挂在一级板块下的细分知识点。",
            "node_type": "concept",
            "rationale": "构成细分层。",
        },
    ],
    "edges": [
        {"source_ref": "R", "target_ref": "A", "relation": "contains", "rationale": "主干归属根。"},
        {"source_ref": "A", "target_ref": "B", "relation": "contains", "rationale": "细分归属主干。"},
    ],
}


@pytest.fixture
def db(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'confirm.db').as_posix()}")

    @event.listens_for(engine, "connect")
    def _foreign_keys(conn, _):
        conn.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    with sessionmaker(engine)() as session:
        yield session
    engine.dispose()


def _goal_and_graph(db):
    goal = Goal(workspace_id="w", title="目标", raw_prompt="做一个图谱", status="confirmed")
    db.add(goal)
    db.flush()
    graph = Graph(workspace_id="w", goal_id=goal.id, title="图谱", status="candidate")
    db.add(graph)
    db.flush()
    return goal, graph


def test_node_repository_opens_the_guard_after_the_node_row(db):
    """The guard row must land after the node it references, never with it."""

    _goal, graph = _goal_and_graph(db)

    node = GraphNodeRepository(db, "w").add(
        GraphNode(workspace_id="w", graph_id=graph.id, label="节点")
    )
    # Committing is the assertion: with FK enforcement on, a guard sharing the
    # node's flush raises FOREIGN KEY constraint failed here.
    db.commit()

    guard = db.get(LearningEligibility, node.id)
    assert guard is not None
    assert guard.graph_id == graph.id
    assert guard.first_engaged_at is None


def test_course_batches_publish_once_and_keep_exact_source(db):
    db.add(Workspace(id="w", name="课程", owner_user_id="tester"))
    goal = Goal(workspace_id="w", title="软件质量保证与测试", raw_prompt="按课程材料学习", status="confirmed")
    db.add(goal)
    db.flush()
    session = ChatSession(workspace_id="w", title="课程带学", goal_id=goal.id)
    file = FileRecord(workspace_id="w", original_name="Topic-4-配置管理.pptx", object_key="test-only", size_bytes=10, sha256="a" * 64)
    db.add_all([session, file]); db.flush()
    chunk = FileTextChunk(workspace_id="w", file_id=file.id, ordinal=0, locator="slide:4", content="示例：配置项变更需要经过评审。", content_hash="b" * 64)
    db.add(chunk)
    user = Message(workspace_id="w", session_id=session.id, role="user", content="按课程材料学习")
    assistant = Message(workspace_id="w", session_id=session.id, role="assistant", content="图谱草稿")
    db.add_all([user, assistant]); db.flush()
    service = GraphChangeSetService(db, "w", "tester")

    def node(ref, label, kind="concept"):
        return dict(ref=ref, label=label, node_type=kind, change="add", description=label, rationale="课程概念")

    def edge(source, target, relation="contains"):
        return dict(source_ref=source, target_ref=target, relation=relation, rationale="课程结构")

    def batch(nodes, edges, materials=()):
        return ModelConversationGraphProposal(graph_title=goal.title, summary="课程资料按批整理", nodes=nodes, edges=edges, materials=list(materials))

    draft = service.create_proposal(session=session, goal=goal, graph=None, source_user_message=user,
        source_assistant_message=assistant, mode="create", base_revision=0,
        proposal=batch([node("R", goal.title, "root"), node("PSP", "PSP")], [edge("R", "PSP")]), provider_trace={})
    next_batch = batch([node("CM", "配置管理"), node("BASE", "配置库"), node("CHANGE", "变更控制"), node("REVIEW", "变更评审")],
        [edge("R", "CM"), edge("CM", "BASE"), edge("BASE", "CHANGE"), edge("CHANGE", "REVIEW"), edge("BASE", "REVIEW", "prerequisite")],
        [dict(node_ref="REVIEW", file_id=file.id, chunk_id=chunk.id)])
    service.append_batch(draft, next_batch, None)
    service.append_batch(draft, next_batch, None)
    from app.core.errors import AppError
    with pytest.raises(AppError, match="prerequisite cycle"):
        service.append_batch(draft, batch([], [edge("REVIEW", "BASE", "prerequisite")]), None)
    assert len(draft.proposal["nodes"]) == 6
    assert db.scalar(select(Graph)) is None
    assert db.scalar(select(FileReference)) is None
    service.confirm(session.id, draft.id)
    ids = draft.result["node_ids"]
    assert len(list(db.scalars(select(GraphNode)))) == 6
    assert study_route(db, "w", "tester", db.get(GraphNode, ids["PSP"]))[1].id == ids["CM"]
    assert ids["BASE"] in study_route(db, "w", "tester", db.get(GraphNode, ids["REVIEW"]))[-1]
    assert LearningMaterialReader(db, "w", "tester").for_nodes([ids["REVIEW"]])[0][2].id == chunk.id
    assert LearningMaterialReader(db, "w", "other").for_nodes([ids["REVIEW"]]) == []
    file.active_revision_id = "reindexed"
    db.flush()
    assert LearningMaterialReader(db, "w", "tester").for_nodes([ids["REVIEW"]]) == []
    service.undo(session.id, draft.id)
    assert db.scalar(select(FileReference)) is None


def test_confirm_materializes_graph_with_an_eligibility_guard_per_node(db):
    """The incident itself: reviewing a create proposal must publish the graph."""

    session = ChatSession(workspace_id="w", title="会话")
    goal = Goal(workspace_id="w", title="目标", raw_prompt="做一个图谱", status="confirmed")
    db.add_all([session, goal])
    db.flush()
    # graph_change_sets references both source messages, so they have to exist.
    user_message = Message(workspace_id="w", session_id=session.id, role="user", content="做一个图谱")
    assistant_message = Message(workspace_id="w", session_id=session.id, role="assistant", content="图谱提案")
    db.add_all([user_message, assistant_message])
    db.flush()
    change_set = GraphChangeSet(
        workspace_id="w",
        session_id=session.id,
        goal_id=goal.id,
        source_user_message_id=user_message.id,
        source_assistant_message_id=assistant_message.id,
        mode="create",
        status="proposed",
        base_revision=0,
        proposal=PROPOSAL,
        provider_trace={},
    )
    db.add(change_set)
    db.commit()

    confirmed = GraphChangeSetService(db, "w", "tester").confirm(session.id, change_set.id)

    assert confirmed.status == "confirmed"
    assert confirmed.graph_id
    nodes = db.scalars(
        select(GraphNode).where(GraphNode.graph_id == confirmed.graph_id)
    ).all()
    assert len(nodes) == len(PROPOSAL["nodes"])
    guards = db.scalars(
        select(LearningEligibility).where(LearningEligibility.graph_id == confirmed.graph_id)
    ).all()
    # Invariant: every materialized node is sweepable by the learning packages.
    assert {guard.node_id for guard in guards} == {node.id for node in nodes}
    assert db.scalars(
        select(GraphEdge).where(GraphEdge.graph_id == confirmed.graph_id)
    ).all()
    graph = db.get(Graph, confirmed.graph_id)
    assert graph is not None and graph.status == "published"
    assert db.get(Goal, goal.id).status == "approved"
    assert graph.cover_svg.startswith("data:image/svg+xml,")
    assert "automatic" in graph.cover_svg
    assert graph.cover_svg == confirmed.result["cover_svg"]


@pytest.mark.parametrize("path", ["sync", "stream", "stream-with-manual-cover"])
def test_candidate_generation_persists_cover(db, path):
    from types import SimpleNamespace

    goal = Goal(workspace_id="w", title="曲奇烘焙", raw_prompt="做一个图谱", status="confirmed")
    db.add(goal)
    db.commit()
    service = GoalService(db, "w", "tester", SimpleNamespace(
        available=True, remote_capability=False, provider_id="local-test"
    ))
    manual_cover = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22/%3E"

    def save_manual_cover(event, payload):
        if event == "graph.root" and path == "stream-with-manual-cover":
            with sessionmaker(db.get_bind())() as writer:
                writer.get(Graph, payload["graph_id"]).cover_svg = manual_cover
                writer.commit()

    if path == "sync":
        graph = service.generate_candidate_graph(goal.id, CandidateGraphRequest())
    else:
        graph = service.stream_candidate_graph(
            goal.id, CandidateGraphStreamRequest(mode="fast"), save_manual_cover
        )

    with sessionmaker(db.get_bind())() as reader:
        saved = reader.get(Graph, graph.id)
        assert saved.cover_svg.startswith("data:image/svg+xml,")
        if path == "stream-with-manual-cover":
            assert saved.cover_svg == manual_cover
        else:
            assert "automatic" in saved.cover_svg
        assert saved.cover_svg == graph.cover_svg
