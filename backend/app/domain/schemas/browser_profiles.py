from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class BrowserProfileCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    allowed_domains: list[str] = Field(min_length=1, max_length=50)
    storage_state: dict[str, Any] | None = None


class BrowserProfileStorageStateUpdateRequest(BaseModel):
    storage_state: dict[str, Any]


class BrowserProfileView(BaseModel):
    id: str
    workspace_id: str
    created_by_user_id: str
    name: str
    allowed_domains: list[str]
    status: str
    has_session: bool
    cookie_count: int
    last_used_at: datetime | None = None
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class BrowserProfileListResponse(BaseModel):
    items: list[BrowserProfileView]
