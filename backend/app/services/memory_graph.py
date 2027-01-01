"""Typed, versioned edges over existing memory publications. Caller owns the transaction."""
from __future__ import annotations

from sqlalchemy import select, update

from app.domain.memory_event_models import MemoryDecision, MemoryDependency as Edge, MemoryIssue
from app.domain.models import MemoryProfileSnapshot
from app.services.memory_governance import Owner, digest


def scoped(owner):
    return (Edge.tenant_id == owner.tenant_id, Edge.workspace_id == owner.workspace_id,
            Edge.subject_user_id == owner.subject_user_id)


def relation(db, owner, kind, source, version, target, target_version, *, scope=None):
    # Edges are immutable, including versions. Derived vertices have a strict type order.
    if source == target:
        raise ValueError("Cyclic memory dependency")
    if kind == "DERIVED_FROM":
        ranks = {"section": 1, "research": 1, "profile": 2}
        if ranks.get(source.partition(":")[0], 0) <= ranks.get(target.partition(":")[0], 0):
            raise ValueError("Invalid derivation order")
    db.add(Edge(**owner.fields(scope), source=source, source_rev=str(version), target=target,
                target_rev=str(target_version), kind=kind))


def sync_conflicts(db, slot, decisions, pairs):
    owner = Owner.of(slot)
    by_id = {d.id: d for d in decisions}
    edges = db.scalars(select(Edge).where(*scoped(owner), Edge.kind == 'CONTRADICTS',
        Edge.scope_key == slot.scope_key, Edge.group_id == slot.id))
    pending = set(pairs)
    for edge in edges:
        pair = (edge.source, edge.target)
        edge.status = 'active' if pair in pairs else 'revoked'
        pending.discard(pair)
    for a, b in sorted(pending):
        db.add(Edge(**owner.fields(slot.scope_key), source=a, source_rev=str(by_id[a].revision),
            target=b, target_rev=str(by_id[b].revision), group_id=slot.id, kind='CONTRADICTS'))


def applicability(db, owner, row, record, condition):
    axes = {**condition}
    if record.node_id:
        axes['node'] = record.node_id
    if record.goal_id:
        axes['goal'] = record.goal_id
    for field, value in axes.items():
        relation(db, owner, 'APPLIES_TO', row.id, row.revision, digest(field, value), '1', scope=row.scope_key)


def neighbors(db, owner, axes):
    if not axes:
        return set()
    d = MemoryDecision
    return set(db.scalars(select(d.record_id).join(Edge, Edge.source == d.id).where(
        *scoped(owner), d.scope_key == Edge.scope_key, d.tenant_id == owner.tenant_id,
        d.workspace_id == owner.workspace_id, d.subject_user_id == owner.subject_user_id,
        d.lifecycle == 'active', d.decision == 'ACCEPT', Edge.status == 'active', Edge.kind == 'APPLIES_TO',
        Edge.target.in_([digest(field, value) for field, value in axes]))))


def revoke_dependents(db, owner, inputs, *, reason='dependency_changed', preserve_inputs=False):
    """Follow reverse derivation edges until exhausted, never jump a subject or traverse a conflict as support."""
    frontier, seen = set(inputs), set()
    while frontier:
        page = sorted(frontier)[:256]
        frontier.difference_update(page)
        seen.update(page)
        rows = db.scalars(select(Edge).where(*scoped(owner), Edge.status == 'active',
            Edge.kind == 'DERIVED_FROM', Edge.target.in_(page)))
        for edge in rows:
            edge.status = 'revoked'
            if edge.source not in seen:
                frontier.add(edge.source)
        withdrawing = set(page).difference(inputs) if preserve_inputs else page
        db.execute(update(Edge).where(*scoped(owner), Edge.source.in_(withdrawing), Edge.status == 'active',
            Edge.kind.in_(('APPLIES_TO', 'DERIVED_FROM', 'OUTCOME_OF'))).values(status='revoked'))
        profiles = [key.split(':', 1)[1] for key in page if key.startswith('profile:')]
        if profiles:
            db.execute(update(MemoryProfileSnapshot).where(MemoryProfileSnapshot.workspace_id == owner.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == owner.subject_user_id,
                MemoryProfileSnapshot.id.in_(profiles)).values(status='stale', stale_reason=reason))
        research = [key.split(':', 1)[1] for key in page if key.startswith('research:')]
        if research:
            for issue in db.scalars(select(MemoryIssue).where(MemoryIssue.scope_key == owner.key,
                    MemoryIssue.id.in_(research)).with_for_update()):
                issue.goal = {}
                issue.status = 'invalidated'
                issue.details = {'result': reason}
        db.flush()
    return seen


def link_profile(db, owner, snapshot, manifest):
    db.flush()
    versions = {k: rev for section in manifest.values() for k, rev in section['refs'].items()}
    d = MemoryDecision
    decisions = {r.record_id:r for r in db.scalars(select(d).where(d.record_id.in_(versions),
        d.workspace_id == owner.workspace_id, d.tenant_id == owner.tenant_id,
        d.subject_user_id == owner.subject_user_id, d.lifecycle == 'active')) if r.revision == versions[r.record_id]}
    for key, section in manifest.items():
        part = 'section:' + digest(snapshot.id, key)
        for ref in section['refs']:
            if ref in decisions:
                row = decisions[ref]
                relation(db, owner, 'DERIVED_FROM', part, snapshot.version, row.id, row.revision)
        relation(db, owner, 'DERIVED_FROM', 'profile:'+snapshot.id, snapshot.version, part, snapshot.version)
