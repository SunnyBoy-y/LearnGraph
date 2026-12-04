from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import WorkspaceSetting

LIVING_AGENT_EXPERIMENT_KEY = "experiments.living_agent"


def living_agent_enabled(db: Session, workspace_id: str) -> bool:
    return db.scalar(
        select(WorkspaceSetting.value).where(
            WorkspaceSetting.workspace_id == workspace_id,
            WorkspaceSetting.key == LIVING_AGENT_EXPERIMENT_KEY,
        )
    ) is True


def require_living_agent_enabled(db: Session, workspace_id: str) -> None:
    if not living_agent_enabled(db, workspace_id):
        raise AppError(403, "living_agent_experiment_disabled", "请先在设置中开启「TA 的一生」实验功能。")
