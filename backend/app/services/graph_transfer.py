from __future__ import annotations

from sqlalchemy.orm import Session

from app.domain.models import Goal, Graph, GraphEdge, GraphNode, GraphRevision, new_id
from app.domain.schemas.graph_transfer import GraphArchive
from app.repositories.audit import AuditRepository


def import_graphs(db: Session, workspace_id: str, actor_id: str, archive: GraphArchive) -> list[Graph]:
    """Create a whole batch atomically, with fresh identities and no learning evidence."""
    imported = []
    try:
        for source in archive.graphs:
            goal = Goal(
                id=new_id(), workspace_id=workspace_id, title=source.title,
                raw_prompt=source.title, intent="learn", status="candidate_ready",
            )
            db.add(goal)
            db.flush()
            graph = Graph(
                id=new_id(), workspace_id=workspace_id, goal_id=goal.id,
                title=source.title, status="candidate", revision=1,
            )
            db.add(graph)
            db.flush()
            node_ids = {node.id: new_id() for node in source.nodes}
            for node in source.nodes:
                db.add(GraphNode(
                    **node.model_dump(exclude={"id"}), id=node_ids[node.id],
                    workspace_id=workspace_id, graph_id=graph.id,
                ))
            db.flush()
            for edge in source.edges:
                db.add(GraphEdge(
                    id=new_id(), workspace_id=workspace_id, graph_id=graph.id,
                    source_node_id=node_ids[edge.source_node_id],
                    target_node_id=node_ids[edge.target_node_id], relation=edge.relation,
                ))
            details = {"node_count": len(source.nodes), "edge_count": len(source.edges)}
            db.add(GraphRevision(
                workspace_id=workspace_id, graph_id=graph.id, revision=1,
                change_type="graph_import", resource_id=graph.id,
                before={}, after=details, actor_id=actor_id,
            ))
            AuditRepository(db, workspace_id).record(
                actor_id=actor_id, action="graph.import", resource_type="graph",
                resource_id=graph.id, details=details,
            )
            imported.append(graph)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return imported
