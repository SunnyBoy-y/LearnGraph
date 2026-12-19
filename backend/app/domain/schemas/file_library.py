from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.domain.schemas.common import ORMModel
from app.domain.schemas.files import FileBatchSelection


class FolderWrite(BaseModel):
    path: str = Field(min_length=1, max_length=500)


class FolderView(ORMModel):
    id: str
    path: str


class LibraryMove(FileBatchSelection):
    folder_id: str | None = Field(default=None, max_length=36)


class OrganizationRequest(FileBatchSelection):
    file_ids: list[str] = Field(min_length=1, max_length=50)
    rename: bool = True
    categorize: bool = True
    instruction: str = Field(default="", max_length=1000)

    @model_validator(mode="after")
    def require_action(self):
        if not self.rename and not self.categorize:
            raise ValueError("Select renaming or categorization")
        return self


class OrganizationSuggestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    file_id: str = Field(min_length=1, max_length=36)
    name: str = Field(min_length=1, max_length=255)
    folder_path: str = Field(max_length=500)
    reason: str = Field(max_length=400)


class OrganizationOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[OrganizationSuggestion] = Field(min_length=1, max_length=50)


class OrganizationEntry(OrganizationSuggestion):
    original_name: str = Field(min_length=1, max_length=255)
    original_folder_id: str | None = Field(max_length=36)
    original_folder_path: str = Field(max_length=500)
    basis: Literal["content", "filename"]


class OrganizationPlan(BaseModel):
    items: list[OrganizationEntry] = Field(min_length=1, max_length=50)


class CleanupRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=2000)
