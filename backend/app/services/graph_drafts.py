"""Paged conversation drafts. Indices never change while a user reviews a draft."""

from __future__ import annotations

import re

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import FileReference, Graph, GraphChangeSet, GraphDraftPage, GraphEdge, GraphNode
from app.domain.schemas.graphs import (
    GraphChangeSetProposal, GraphDraftEdit, ModelConversationGraphProposal, ProjectedGraphChanges,
)
from app.services.learning_materials import LearningMaterialReader


PAGE_SIZE = {key: GraphChangeSetProposal.model_json_schema()["properties"][key]["maxItems"]
             for key in ("nodes", "edges", "materials")}
HISTORY_LIMIT = 50


def version(item: GraphChangeSet) -> int:
    return item.proposal.get("review", {}).get("version", 1)


def check_version(item: GraphChangeSet, expected: int | None) -> None:
    if expected is not None and version(item) != expected:
        raise AppError(409, "graph_draft_changed", "草案已改变，请刷新后重新审阅。")


def project(data: ModelConversationGraphProposal, excluded: set[str]):
    """Excluding an added parent or containment link excludes its dependent subtree."""
    ignored = set(excluded)
    added = {n.ref for n in data.nodes if n.change == "add"}
    hidden = {n.ref for i, n in enumerate(data.nodes) if f"nodes:{i}" in ignored}
    children: dict[str, list[str]] = {}
    for i, edge in enumerate(data.edges):
        if edge.relation == "contains" and edge.target_ref in added:
            children.setdefault(edge.source_ref, []).append(edge.target_ref)
            if f"edges:{i}" in ignored:
                hidden.add(edge.target_ref)
    todo = list(hidden)
    while todo:
        for ref in children.get(todo.pop(), []):
            if ref not in hidden:
                hidden.add(ref)
                todo.append(ref)
    ignored.update(f"nodes:{i}" for i, n in enumerate(data.nodes) if n.ref in hidden)
    ignored.update(f"edges:{i}" for i, e in enumerate(data.edges) if hidden.intersection((e.source_ref, e.target_ref)))
    ignored.update(f"materials:{i}" for i, m in enumerate(data.materials) if m.node_ref in hidden)
    return data.model_copy(update={
        key: [row for i, row in enumerate(getattr(data, key)) if f"{key}:{i}" not in ignored]
        for key in PAGE_SIZE
    }), ignored


def item_counts(data):
    return {key: len(getattr(data, key)) for key in PAGE_SIZE}


class GraphDraft:
    def __init__(self, db: Session, item: GraphChangeSet, actor_id: str):
        self.db = db
        self.item = item
        self.reader = LearningMaterialReader(db, item.workspace_id, actor_id)
        self.meta = dict(item.proposal.get("review") or {})
        self.excluded = set(self.meta.get("excluded", []))
        self.pages = {row.page: row for row in db.scalars(select(GraphDraftPage).where(
            GraphDraftPage.change_set_id == item.id, GraphDraftPage.workspace_id == item.workspace_id))}
        self.baseline = dict(self.pages[0].changes) if 0 in self.pages else {}
        # Keep private row snapshots out of the public proposal and chat payloads.
        self.actor_id = actor_id
        history = self.baseline.get('__history__', {})
        self.history = {direction: list(history.get(direction, [])) if history.get('actor') == actor_id else []
                        for direction in ('undo', 'redo')}
        raw = {key: list(item.proposal.get(key, [])) for key in PAGE_SIZE}
        for number in range(1, self.meta.get("pages", 1)):
            if number not in self.pages:
                raise AppError(409, "graph_draft_incomplete", "草案分页不完整，不能提交。")
            for key in PAGE_SIZE:
                raw[key].extend(self.pages[number].changes[key])
        self.data = ProjectedGraphChanges(graph_title=item.proposal["graph_title"], summary=item.proposal["summary"], **raw)

    def save(self, *, new=False, batch=False):
        item = self.item
        active, ignored = project(self.data, self.excluded)
        current = version(item)
        if not new:
            conditions = [GraphChangeSet.workspace_id == item.workspace_id, GraphChangeSet.id == item.id,
                          GraphChangeSet.status == "proposed"]
            stored = GraphChangeSet.proposal["review"]["version"].as_integer()
            conditions.append(stored == current if self.meta.get("version") else stored.is_(None))
            matched = self.db.execute(update(GraphChangeSet).where(*conditions)
                .values(status="proposed").execution_options(synchronize_session=False))
            if matched.rowcount != 1:
                raise AppError(409, "graph_draft_changed", "草案已改变，请刷新后重新审阅。")
        raw = self.data.model_dump(mode="json")
        pages = max(1, max((len(raw[key]) + size - 1) // size for key, size in PAGE_SIZE.items()))
        self.meta.update(version=1 if new else current + 1, pages=pages,
                         batches=1 if new else self.meta.get("batches", 1) + int(batch),
                         excluded=sorted(self.excluded), ignored=sorted(ignored),
                         total=item_counts(self.data), active=item_counts(active))
        def store(index, values):
            page = self.pages.get(index)
            if page is None:
                page = GraphDraftPage(workspace_id=item.workspace_id, change_set_id=item.id, page=index)
                self.db.add(page)
                self.pages[index] = page
            if page.changes != values:
                page.changes = values
        if batch:
            self.baseline.pop('__history__', None)
        store(0, self.baseline)
        for number in range(pages):
            rows = {key: raw[key][number * size:(number + 1) * size] for key, size in PAGE_SIZE.items()}
            if number:
                store(number, rows)
            else:
                item.proposal = dict(graph_title=self.data.graph_title, summary=self.data.summary,
                                     review=dict(self.meta), **rows)
        self.db.flush()

    def remember_nodes(self, graph: Graph | None):
        if not graph:
            return
        refs = {node.node_id for node in self.data.nodes if node.node_id}
        refs.update(r for e in self.data.edges for r in (e.source_ref, e.target_ref))
        refs.update(m.node_ref for m in self.data.materials)
        refs.difference_update(self.baseline)
        if refs:
            for n in self.db.scalars(select(GraphNode).where(GraphNode.workspace_id == self.item.workspace_id,
                    GraphNode.graph_id == graph.id, GraphNode.id.in_(refs))):
                self.baseline[n.id] = [n.label, n.description, n.node_type]

    def row_issues(self, graph: Graph | None, *, start=0, end=None, include_sources=False):
        issues, details = {}, {}
        w = self.item.workspace_id
        labels: dict[str, str] = {n.ref: n.label for n in self.data.nodes}
        changed: set[str] = set()
        links = set()
        page_links = set()
        existing = {}
        by_pair = {}
        if graph:
            ids = set()
            for n in self.db.scalars(select(GraphNode).where(GraphNode.workspace_id == w, GraphNode.graph_id == graph.id)):
                labels[n.id] = n.label
                ids.add(n.id)
                if n.id in self.baseline and self.baseline[n.id] != [n.label, n.description, n.node_type]:
                    changed.add(n.id)
            changed.update(set(self.baseline) - ids - {'__history__', '__applied__'})
            existing = {e.id: (e.source_node_id, e.target_node_id, e.relation) for e in self.db.scalars(
                select(GraphEdge).where(GraphEdge.workspace_id == w, GraphEdge.graph_id == graph.id))}
            for edge_id, (a, b, relation) in existing.items():
                if relation in {"analogy", "prerequisite", "related", "contrast", "application"}:
                    by_pair.setdefault((a, b), []).append({"id": edge_id, "relation": relation})
            if self.data.materials:
                for link in self.db.scalars(select(FileReference).where(FileReference.workspace_id == w,
                        FileReference.target_type == "node", FileReference.target_id.in_(ids))):
                    meta = link.metadata_json or {}
                    locator = meta.get("chunk_id") or (link.locator or "").removeprefix("chunk:")
                    if locator:
                        links.add((link.target_id, link.file_id, locator, link.relation))
                    elif meta.get("page_start") and meta.get("page_end", meta["page_start"]) == meta["page_start"]:
                        page_links.add((link.target_id, link.file_id, meta["page_start"], link.relation))
        existing_keys = set(existing.values())
        names = {n.ref: n.node_id for n in self.data.nodes if n.node_id}
        self.reader.preload([*self.data.materials, *(p for e in self.data.edges for p in e.evidence)])
        rows = []
        offset = 0
        for group in PAGE_SIZE:
            items = getattr(self.data, group)
            for i, row in enumerate(items):
                key = f"{group}:{i}"
                pins = []
                alternatives = []
                if group == "nodes":
                    refs = [row.node_id or row.ref]
                    if row.node_id in self.baseline:
                        details[key] = self.baseline[row.node_id][:2]
                elif group == "edges":
                    refs = [names.get(r, r) for r in (row.source_ref, row.target_ref)]
                    pins = row.evidence
                    if row.relation != 'contains':
                        alternatives = [a for a in by_pair.get(tuple(refs), []) if a['relation'] != row.relation]
                    if row.replace_edge_id and existing.get(row.replace_edge_id) != (*refs, row.previous_relation):
                        issues[key] = "原关系已变，请排除此项后重新提议。"
                    elif row.replace_edge_id and self.meta.get('approved_replacements', {}).get(key) != row.replace_edge_id:
                        issues[key] = "请明确选择保留或替换原图关系。"
                    if (*refs, row.relation) in existing_keys:
                        issues[key] = "图中已有这条关系，请排除重复项。"
                else:
                    refs = [names.get(row.node_ref, row.node_ref)]
                    pins = [row]
                    resolved = self.reader.resolve(row.file_id, row.chunk_id)
                    locator = resolved[1].locator if resolved else ''
                    match = re.match(r'^(?:page|slide):(\d+)', locator or '')
                    if (any((refs[0], row.file_id, mark, row.relation_type) in links for mark in (row.chunk_id, locator))
                            or match and (refs[0], row.file_id, int(match[1]), row.relation_type) in page_links):
                        issues[key] = "此节点已挂载相同资料，请排除重复项。"
                if changed.intersection(refs):
                    issues[key] = "相关节点已被修改，请对照最新内容，排除后重新提议。"
                sources = [source for p in pins if (source := self.reader.source(p))]
                if len(sources) != len(pins):
                    issues[key] = "材料已换版或无权访问，请排除并重新核查。"
                if include_sources and start <= i + offset and (end is None or i + offset < end):
                    change = row.model_dump(exclude={"evidence"})
                    if len(sources) != len(pins) and group == "edges":
                        change.update(rationale="", conditions="")
                    rows.append({"key": key, "index": i, "group": group, "labels": [labels.get(r, r) for r in refs],
                                 "before": details.get(key), "change": change, "sources": sources, "alternatives": alternatives,
                                 "replacement_pending": bool(group == 'edges' and row.replace_edge_id and
                                     self.meta.get('approved_replacements', {}).get(key) != row.replace_edge_id),
                                 "issue": issues.get(key)})
            offset += len(items)
        return issues, rows

    def check(self, graph):
        active, ignored = project(self.data, self.excluded)
        issues, _ = self.row_issues(graph)
        problems = {k: v for k, v in issues.items() if k not in ignored}
        if problems:
            raise AppError(409, "graph_draft_conflict", next(iter(problems.values())), {"conflicts": problems})
        return active

    def _snapshot(self, group: str, index: int):
        key = f'{group}:{index}'
        return {'group': group, 'index': index, 'excluded': key in self.excluded,
                'approved': self.meta.get('approved_replacements', {}).get(key),
                'row': getattr(self.data, group)[index].model_dump(mode='json')}

    def _move_history(self, direction: str):
        if not self.history[direction]:
            raise AppError(409, 'graph_draft_changed', '没有可恢复的草案操作，请刷新后重试。')
        saved = self.history[direction].pop()
        group, index = saved['group'], saved['index']
        inverse = 'redo' if direction == 'undo' else 'undo'
        self.history[inverse].append(self._snapshot(group, index))
        items = getattr(self.data, group)
        items[index] = type(items[index]).model_validate(saved['row'])
        key = f'{group}:{index}'
        if saved['excluded']:
            self.excluded.add(key)
        else:
            self.excluded.discard(key)
        if group == 'edges':
            self.meta['approved_replacements'] = {**self.meta.get('approved_replacements', {}), key: saved['approved']}
        self.baseline['__history__'] = {'actor': self.actor_id, **self.history}

    def edit(self, edit: GraphDraftEdit, graph):
        check_version(self.item, edit.version)
        if self.item.status != "proposed":
            raise AppError(409, "graph_draft_changed", "这份草案已处理。")
        if edit.action in ('undo', 'redo'):
            self._move_history(edit.action)
            return
        if edit.action == "rebase":
            if not graph:
                raise AppError(409, "graph_draft_changed", "没有可重新对照的原图。")
            if not self.meta.get("version") and self.item.base_revision != graph.revision:
                raise AppError(409, "graph_draft_changed", "旧草案没有原始快照，请重新生成。")
            self.check(graph)
            self.item.base_revision = graph.revision
            self.history = {'undo': [], 'redo': []}
            self.baseline.pop('__history__', None)
            return
        items = getattr(self.data, edit.group)
        if edit.index >= len(items):
            raise AppError(404, "graph_change_missing", "改动不存在。")
        row = items[edit.index]
        previous = self._snapshot(edit.group, edit.index)
        key = f"{edit.group}:{edit.index}"
        if edit.action == "exclude":
            self.excluded.add(key)
        elif edit.action == "restore":
            self.excluded.discard(key)
        elif edit.action == 'replace':
            old = self.db.get(GraphEdge, edit.replace_edge_id) if edit.replace_edge_id else None
            names = {n.ref: n.node_id for n in self.data.nodes if n.node_id}
            if edit.replace_edge_id and (not graph or not old or old.graph_id != graph.id or old.workspace_id != self.item.workspace_id
                    or old.source_node_id != names.get(row.source_ref, row.source_ref)
                    or old.target_node_id != names.get(row.target_ref, row.target_ref)):
                raise AppError(409, 'graph_relation_changed', '原关系不存在或不属于当前节点对。')
            try:
                items[edit.index] = type(row).model_validate({**row.model_dump(), 'replace_edge_id': edit.replace_edge_id,
                                                             'previous_relation': old.relation if old else None})
                self.meta['approved_replacements'] = {**self.meta.get('approved_replacements', {}), key: edit.replace_edge_id}
            except ValueError as exc:
                raise AppError(422, 'graph_relation_changed', '不能替换目录关系或相同类型的联系。') from exc
        else:
            if edit.group == "materials" or (edit.group == "edges" and 'contains' in (row.relation, edit.relation)):
                raise AppError(422, "graph_draft_edit_invalid", "不能在此处更改章节归属或引用位置。")
            values = edit.model_dump(exclude_none=True, exclude={"action", "version", "group", "index"})
            if edit.group == "edges":
                values["origin"] = "user"
            try:
                items[edit.index] = type(row).model_validate({**row.model_dump(), **values})
            except ValueError as exc:
                raise AppError(422, "graph_draft_edit_invalid", "修改无效。结构类比需要两端依据和成立条件。") from exc
        if previous != self._snapshot(edit.group, edit.index):
            self.history = {'undo': [*self.history['undo'], previous][-HISTORY_LIMIT:], 'redo': []}
            self.baseline['__history__'] = {'actor': self.actor_id, **self.history}
