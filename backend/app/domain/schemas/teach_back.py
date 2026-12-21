from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

Key = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=180)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=6000)]


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0)
    request_id: Key
    provider_id: str | None = Field(None, max_length=36)
    model_id: str | None = Field(None, max_length=160)
    thinking_mode: str | None = Field(None, max_length=60)


class Prepare(Command):
    content: str = Field("", max_length=12000)
    file_ids: list[Key] = Field(default_factory=list, max_length=24)
    refresh: bool = False


class TopicItem(BaseModel):
    id: Key | None = None
    title: Title


class Topics(Command):
    items: list[TopicItem] = Field(default_factory=list, max_length=150)
    undo: bool = False


class Turn(Command):
    action: Literal["start", "explain", "hint", "finish", "retry", "rephrase", "next"]
    topic_id: Key
    content: str = Field("", max_length=30000)


class Candidate(TopicItem):
    refs: list[Key] = Field(default_factory=list, max_length=24)


class Plan(BaseModel):
    reply: Text
    topics: list[Candidate] = Field(max_length=150)
    focus: str = Field(default="", max_length=180)


class Material(BaseModel):
    ref: Key
    kind: Literal["quote", "page", "image", "code", "table", "formula"]
    quote: str = Field(default="", max_length=1000)
    effect: Literal["none", "highlight", "mask", "crop", "circle", "arrow"] = "none"
    # Only for images the provider actually saw, in normalized x,y,width,height.
    region: list[float] = Field(default_factory=list, max_length=4)


class Dialogue(BaseModel):
    reply: Text
    intent: Literal["explain", "adjust", "help", "skip"] = "explain"
    suggest_evaluation: bool = False
    refs: list[Key] = Field(default_factory=list, max_length=8)
    materials: list[Material] = Field(default_factory=list, max_length=3)
    diagram: str = Field(default="", max_length=1500)
    points: list[Title] = Field(default_factory=list, max_length=3)


class Annotation(BaseModel):
    message_id: Key
    quote: Text
    type: Literal["correct", "incorrect", "corrected", "imprecise"]
    explanation: Text
    prefix: str = Field("", max_length=120)
    suffix: str = Field("", max_length=120)


class Evaluation(BaseModel):
    reply: Text
    accuracy: int = Field(ge=0, le=100)
    completeness: int = Field(ge=0, le=100)
    reasoning: int | None = Field(None, ge=0, le=100)
    transfer: int | None = Field(None, ge=0, le=100)
    annotations: list[Annotation] = Field(max_length=100)
    missing: list[Text] = Field(max_length=30)
    suggestion: Text
    refs: list[Key] = Field(default_factory=list, max_length=8)
