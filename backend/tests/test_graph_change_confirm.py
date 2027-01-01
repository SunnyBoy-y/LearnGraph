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
from app.core.errors import AppError
from app.domain.models import DocumentRevision, GraphDraftPage, GraphRelationEvidence
from app.domain.schemas.graphs import GraphDraftEdit
from app.services.knowledge_discovery import KnowledgeDiscovery, ScanRequest, Findings, Reading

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


def _textbook(db, texts, pages=None):
    file = FileRecord(workspace_id="w", original_name="教材.pptx", object_key="test-only-" + str(len(texts)),
                      size_bytes=10, sha256="a" * 64, parse_status="indexed")
    db.add(file)
    db.flush()
    revision = DocumentRevision(workspace_id="w", file_id=file.id, revision_no=1, source_sha256=file.sha256,
        size_bytes=10, mime_detected="test", config_hash="x", created_by="tester", status="indexed",
        artifact_manifest={"page_count": pages or len(texts)})
    db.add(revision)
    db.flush()
    file.active_revision_id = revision.id
    chunks = [FileTextChunk(workspace_id="w", file_id=file.id, document_revision_id=revision.id,
        ordinal=i, locator=f"slide:{page}", content=text, content_hash=str(i).zfill(64))
        for i, (page, text) in enumerate(texts.items())]
    db.add_all(chunks)
    db.commit()
    return file, chunks


def test_ordered_scan_gaps_and_invalid_quotes(db, monkeypatch):
    db.add(Workspace(id="w", name="课程", owner_user_id="tester"))
    first, _ = _textbook(db, {1: "直接使用公式"})
    second, _ = _textbook(db, {i: "定义讲解" if i == 7 else "其他内容" for i in range(1, 9)})
    missing, _ = _textbook(db, {i: "其他内容" for i in range(1, 6)}, 8)
    svc = KnowledgeDiscovery(db, "w", "tester")

    def read(chat, prompt, data, schema):
        return Reading(incomplete=False, occurrences=[dict(segment=i, topic="公式", quote=text,
            role="explain" if text == "定义讲解" else "use") for i, text in enumerate(data["segments"]) if text != "其他内容"])

    monkeypatch.setattr("app.services.knowledge_discovery.generate", read)

    def run(*files):
        case = svc.start(ScanRequest(file_ids=[f.id for f in files], topic="公式"))
        return svc.advance(case["id"], 0, None)

    assert run(first, second)["finding"] == "missing"
    ok = run(second, first)
    assert ok["finding"] == "explained" and ok["observations"][0]["source"]["locator"] == "slide:7"
    gap = run(missing, first)
    assert gap["finding"] == "unknown" and gap["files"][0]["missing"] == [6, 7, 8]
    monkeypatch.setattr("app.services.knowledge_discovery.generate", lambda *_: Reading(incomplete=False,
        occurrences=[dict(segment=0, topic="公式", quote="虚构文字", role="use")]))
    assert run(first)["finding"] == "unknown"
    with pytest.raises(AppError):
        KnowledgeDiscovery(db, "w", "other").get(ok["id"])


def test_find_review_and_use_live_evidence(db, monkeypatch):
    db.add(Workspace(id="w", name="课程", owner_user_id="tester"))
    goal, graph = _goal_and_graph(db)
    graph.status = "published"
    db.add_all([GraphNode(workspace_id="w", graph_id=graph.id, id=i, label=i, node_type="root" if i == "root" else "concept")
                for i in ["root", "A", "B", "C"]])
    file, chunks = _textbook(db, {1: "过平衡点时速度最大", 2: "电荷为零时电流最大", 3: "电流表读数"})
    svc = KnowledgeDiscovery(db, "w", "tester")
    calls = []

    def model(chat, prompt, data, schema):
        calls.append(schema)
        if schema == Reading:
            return Reading(incomplete=False, occurrences=[dict(segment=i, node=i, topic=t, role="uncertain" if i == 2 else "explain", quote=t)
                for i, t in enumerate(data["segments"])])
        assert set(data) == {0, 1}
        return Findings(relations=[dict(source=0, target=1, relation="analogy", origin="inferred",
            rationale="两个模型的导数都在此处达到最大幅值", conditions="理想无损系统", attach_example=True)])

    monkeypatch.setattr("app.services.knowledge_discovery.generate", model)
    scan = svc.start(ScanRequest(file_ids=[file.id], graph_id=graph.id))
    assert not svc.advance(scan["id"], 0, None)["complete"]
    assert svc.advance(scan["id"], 0, None)["cursor"] == 1
    assert len(svc.advance(scan["id"], 1, None)["relations"]) == 1
    assert calls == [Reading, Findings]
    result = svc.propose(scan["id"])
    assert result == svc.propose(scan["id"]) and svc.recent(graph.id, None)[0]["proposal"] == result
    service = GraphChangeSetService(db, "w", "tester")
    pair = (result["session_id"], result["id"])
    assert db.scalar(select(GraphEdge)) is None
    view = service.review(*pair)
    assert len(view["rows"][0]["sources"]) == 2
    assert view['overlay']['materials'] == [{'key': 'materials:0', 'node': 'B'}]
    assert view['overlay']['edges'][0]['previous_relation'] is None
    assert view["active"] == {"nodes": 0, "edges": 1, "materials": 1}
    service.review(*pair, edit=GraphDraftEdit(version=1, action="edit", relation="prerequisite"))
    service.review(*pair, edit=GraphDraftEdit(version=2, action="edit", relation="analogy"))
    with pytest.raises(AppError, match="草案已改变"):
        service.confirm(*pair, expected_version=2)
    db.rollback()
    db.add(FileReference(workspace_id="w", file_id=file.id, target_type="node", target_id="B", relation="example",
                         locator=chunks[1].locator))
    graph.revision += 1
    db.commit()
    assert service.review(*pair)["rows"][1]["issue"]
    service.review(*pair, edit=GraphDraftEdit(version=3, action="exclude", group="materials"))
    service.review(*pair, edit=GraphDraftEdit(version=4, action="rebase"))
    service.confirm(*pair, expected_version=5)
    service.confirm(*pair, expected_version=5)
    assert [e.relation for e in db.scalars(select(GraphEdge))] == ["analogy"]
    def inspect(actor="tester"):
        return LearningMaterialReader(db, "w", actor).judgements(graph.id, ["B"])[0]
    assert inspect()["conditions"] == "理想无损系统"
    assert inspect("other")["stale"] and not inspect("other")["sources"]
    original = file.active_revision_id
    file.active_revision_id = "new"
    db.commit()
    assert inspect()["stale"] and not inspect()["rationale"]
    file.active_revision_id = original
    db.commit()
    service.undo(*pair)
    assert db.scalar(select(GraphRelationEvidence)) is None and db.scalar(select(FileReference)) is not None

    old = GraphEdge(workspace_id="w", graph_id=graph.id, source_node_id="A", target_node_id="B", relation="prerequisite")
    db.add(old)
    db.commit()
    db.add(GraphRelationEvidence(workspace_id="w", edge_id=old.id, judgement={"origin":"user", "rationale":"人工先修"}))
    db.commit()
    scan = svc.start(ScanRequest(file_ids=[file.id], graph_id=graph.id))
    svc.advance(scan['id'], 0, None)
    svc.advance(scan['id'], 1, None)
    result = svc.propose(scan['id'])
    pair = result['session_id'], result['id']
    view = service.review(*pair)
    assert view['rows'][0]['alternatives'] == [{'id':old.id, 'relation':'prerequisite'}]
    assert not view['rows'][0]['change']['replace_edge_id']
    with sessionmaker(db.get_bind())() as peer:
        from app.services.graph_drafts import GraphDraft
        stale = GraphDraft(peer, peer.get(GraphChangeSet, pair[1]), 'tester')
        service.review(*pair, edit=GraphDraftEdit(version=1, action='exclude', group='materials'))
        with pytest.raises(AppError, match='草案已改变'):
            stale.save()
        peer.rollback()
    change = service.review(*pair, edit=GraphDraftEdit(version=2, action='replace', replace_edge_id=old.id))
    assert change['overlay']['materials'] == []
    assert change['overlay']['edges'] == [{'source': 'A', 'target': 'B', 'key': 'edges:0', 'relation': 'analogy',
                                           'replace_edge_id': old.id, 'previous_relation': 'prerequisite'}]
    assert old.relation == 'prerequisite'
    assert change['can_undo'] and not change['can_redo']
    reverted = service.review(*pair, edit=GraphDraftEdit(version=3, action='undo'))
    assert not reverted['overlay']['edges'][0]['replace_edge_id'] and not reverted['overlay']['materials']
    assert reverted['can_redo'] and reverted['can_undo']
    assert service.review(*pair, edit=GraphDraftEdit(version=4, action='redo'))['overlay'] == change['overlay']
    service.confirm(*pair, expected_version=5)
    assert old.relation == 'analogy' and inspect()['rationale'] != '人工先修'
    applied_revision = graph.revision
    service.undo(*pair)
    assert old.relation == 'prerequisite' and inspect()['rationale'] == '人工先修'
    assert service.review(*pair)['can_redo'] and not service.review(*pair)['can_undo']
    with pytest.raises(AppError, match='不能再次确认'):
        service.confirm(*pair)
    db.rollback()
    source = db.get(GraphRelationEvidence, old.id)
    previous = source.judgement
    source.judgement = {**previous, 'rationale': '他人修订'}
    db.commit()
    with pytest.raises(AppError, match='依据已被修改'):
        service.redo(*pair, expected_revision=graph.revision)
    db.rollback()
    source.judgement = previous
    db.commit()
    service.redo(*pair, expected_revision=graph.revision)
    assert graph.revision == applied_revision + 2 and old.relation == 'analogy'
    assert service.review(*pair)['can_undo'] and not service.review(*pair)['can_redo']
    with pytest.raises(AppError):
        service.undo(*pair, expected_revision=applied_revision)
    db.rollback()
    service.undo(*pair, expected_revision=graph.revision)
    assert old.relation == 'prerequisite' and inspect()['rationale'] == '人工先修'
    with pytest.raises(AppError, match='撤销已失效'):
        service.redo(*pair, expected_revision=applied_revision + 1)
    db.rollback()
    tip = graph.revision
    graph.revision += 1
    db.commit()
    assert not service.review(*pair)['can_redo']
    with pytest.raises(AppError, match='已有其他修改'):
        service.redo(*pair, expected_revision=tip)
    db.rollback()
    assert old.relation == 'prerequisite'


def test_paged_draft_survives_reload_and_exclusion(db):
    db.add(Workspace(id="w", name="课程", owner_user_id="tester"))
    goal, graph = _goal_and_graph(db)
    db.add(GraphNode(workspace_id="w", graph_id=graph.id, id="R", label="根", node_type="root"))
    session = ChatSession(workspace_id="w", title="多批草案", goal_id=goal.id)
    db.add(session)
    file, chunks = _textbook(db, {1: "资料", 2: "练习"})
    user, assistant = [Message(workspace_id="w", session_id=session.id, role=r, content="草案") for r in ("user", "assistant")]
    db.add_all([user, assistant])
    db.flush()
    service = GraphChangeSetService(db, "w", "tester")
    draft = None
    for page in range(16):
        refs = [f"N{page}_{j}" for j in range(12)]
        batch = ModelConversationGraphProposal(graph_title="课程", summary="新增章节",
            nodes=[dict(ref=r, change="add", label=r, description=r, rationale=r) for r in refs],
            edges=[dict(source_ref="R", target_ref=r, relation=k, rationale=r) for r in refs for k in ("contains", "related")],
            materials=[dict(node_ref=r, file_id=file.id, chunk_id=c.id) for r in refs for c in chunks])
        if draft is None:
            draft = service.create_proposal(session=session, goal=goal, graph=graph, source_user_message=user,
                source_assistant_message=assistant, mode="update", base_revision=graph.revision, proposal=batch, provider_trace={})
        else:
            service.append_batch(draft, batch, graph)
    assert draft is not None
    db.commit()
    pair = session.id, draft.id
    assert db.get(GraphDraftPage, (draft.id, 1)) is not None
    db.expunge_all()
    view = service.review(*pair, edit=GraphDraftEdit(version=16, group="nodes", action="exclude", index=191), start=958)
    assert view["total"] == dict(nodes=192, edges=384, materials=384)
    assert view["active"] == dict(nodes=191, edges=382, materials=382)
    assert len(view["rows"]) == 2 and all(r["key"] in view["ignored"] for r in view["rows"])
    db.expunge_all()
    restored = service.review(*pair, edit=GraphDraftEdit(version=17, action='undo'))
    assert not restored['ignored'] and restored['can_redo'] and not restored['can_undo']
    assert service.review(*pair, edit=GraphDraftEdit(version=18, action='redo'))['ignored'] == view['ignored']
    assert not service.review(*pair, edit=GraphDraftEdit(version=19, group="nodes", action="restore", index=191))["ignored"]
    service.review(*pair, edit=GraphDraftEdit(version=20, action='undo'))
    new_branch = service.review(*pair, edit=GraphDraftEdit(version=21, action='restore', group='nodes', index=191))
    assert not new_branch['can_redo'] and not new_branch['ignored']
    with pytest.raises(AppError, match='没有可恢复'):
        service.review(*pair, edit=GraphDraftEdit(version=22, action='redo'))
    db.rollback()
    service.confirm(*pair, expected_version=22)
    assert len(list(db.scalars(select(FileReference)))) == 384
    ref = db.scalar(select(FileReference))
    original_metadata = ref.metadata_json
    ref.metadata_json = {**ref.metadata_json, 'reason': '人工复核批注'}
    db.commit()
    with pytest.raises(AppError, match='已被修改'):
        service.undo(*pair)
    db.rollback()
    assert ref.metadata_json['reason'] == '人工复核批注'
    ref.metadata_json = original_metadata
    db.commit()
    service.undo(*pair)
    db.expunge_all()
    assert [node.id for node in db.scalars(select(GraphNode))] == ['R']
    assert db.scalar(select(GraphEdge)) is None and db.scalar(select(FileReference)) is None
    current = service.review(*pair)
    assert current['can_redo'] and not current['can_undo']
    service.redo(*pair, expected_revision=current['current_revision'])
    db.expunge_all()
    assert len(list(db.scalars(select(GraphNode)))) == 193
    assert len(list(db.scalars(select(GraphEdge)))) == 384
    assert len(list(db.scalars(select(FileReference)))) == 384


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


@pytest.mark.parametrize("same_clock_tick", [False, True])
def test_course_batches_publish_once_and_keep_exact_source(db, monkeypatch, same_clock_tick):
    if same_clock_tick:
        from datetime import datetime, timezone
        from app.services import graph_changes

        # Make the tie deterministic: the later chapter's UUID sorts first.
        tick = datetime(2026, 12, 1, tzinfo=timezone.utc)
        monkeypatch.setattr(graph_changes, "utc_now", lambda: tick)
        insert = GraphNodeRepository.add

        def fixed_defaults(repo, node):
            if node.label in {"PSP", "配置管理"}:
                node.id = "00000000-0000-4000-8000-00000000000" + ("2" if node.label == "PSP" else "1")
            if node.created_at is None:
                node.created_at = tick
            return insert(repo, node)

        monkeypatch.setattr(GraphNodeRepository, "add", fixed_defaults)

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
