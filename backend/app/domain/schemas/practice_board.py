"""Typed, inert drawing and draft data shared by practice and Agent tools."""

from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.domain.schemas.learning import ModelGeneratedExerciseItem


Ink = Literal["teal", "blue", "amber", "red", "ink"]
Coordinate = Annotated[float, Field(ge=-100000, le=100000, allow_inf_nan=False)]
Point = Annotated[list[Coordinate], Field(min_length=2, max_length=2)]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=400)]


class Stroke(BaseModel):
    kind: Literal["line", "arrow", "polygon", "dot", "circle", "polynomial", "shade"]
    points: list[Point] = Field(min_length=1, max_length=128)
    color: Ink = "ink"
    label: str = Field(default="", max_length=80)
    dashed: bool = False
    coefficients: list[Coordinate] = Field(default_factory=list, max_length=7)
    lower: list[Coordinate] = Field(default_factory=list, max_length=7)

    @model_validator(mode="after")
    def geometry(self):
        if self.kind != "dot" and len(self.points) < 2:
            raise ValueError("Two endpoints required")
        if self.kind in ("polynomial", "shade") and not self.coefficients:
            raise ValueError("Provide coefficients in ascending power order")
        return self


class Diagram(BaseModel):
    bounds: list[Coordinate] = Field(min_length=4, max_length=4)
    axes: bool = False
    strokes: list[Stroke] = Field(default_factory=list, max_length=48)
    description: ShortText

    @model_validator(mode="after")
    def ranges(self):
        x0, y0, x1, y1 = self.bounds
        if x1 - x0 < 0.0001 or y1 - y0 < 0.0001:
            raise ValueError("Use [xmin, ymin, xmax, ymax] with non-empty ranges")
        return self


class Highlight(BaseModel):
    quote: ShortText
    note: ShortText
    color: Ink = "teal"


class BoardNotes(BaseModel):
    highlights: list[Highlight] = Field(default_factory=list, max_length=16)
    overlay: list[Stroke] = Field(default_factory=list, max_length=32)
    diagram: Diagram | None = None


class PaperLayout(BaseModel):
    font: Literal["serif", "sans", "kai"] = "serif"
    columns: Literal[1, 2] = 1
    accent: str = Field(default="#222222", pattern=r"^#[0-9a-fA-F]{6}$")
    leading: float = Field(default=1.8, ge=1.3, le=2.5)
    instructions: str = Field(default="", max_length=500)


class DraftQuestion(ModelGeneratedExerciseItem):
    illustration_file_id: str | None = Field(default=None, min_length=1, max_length=36)
    points: int = Field(default=5, ge=1, le=100)
    difficulty: Literal["easy", "medium", "hard"] = "medium"
    diagram: Diagram | None = None
    page: int | None = Field(default=None, ge=1, le=10000)
    originally_wrong: bool = False
    uncertainties: list[ShortText] = Field(default_factory=list, max_length=12)
    handwriting: str = Field(default="", max_length=1500)

    @model_validator(mode="after")
    def check_question(self):
        if not self.prompt.strip() or not self.explanation.strip():
            raise ValueError("Provide a clean prompt and explanation")
        keys = self.answer_key if isinstance(self.answer_key, list) else [self.answer_key]
        if any(len(value) > 4000 for value in keys + self.options) or len(set(self.options)) != len(self.options):
            raise ValueError("Duplicate or excessively long options/answers")
        if self.question_type in ("single_choice", "multiple_choice"):
            if len(self.options) < 2 or not set(keys).issubset(self.options):
                raise ValueError("Use the exact option text for each answer, not its letter")
        if self.question_type == "multiple_choice":
            if len(set(keys)) < 2 or len(keys) != len(set(keys)):
                raise ValueError("Multiple choice requires at least two distinct correct options")
        elif len(keys) != 1:
            raise ValueError("Only multiple choice accepts multiple answers")
        if self.question_type == "short_answer" and not any(p.strip() for p in self.rubric_points):
            raise ValueError("Supply the grading points for the written answer")
        return self


class PaperDraft(BaseModel):
    title: str = Field(min_length=1, max_length=180)
    questions: list[DraftQuestion] = Field(min_length=1, max_length=30)
    layout: PaperLayout | None = None


class PracticeContext(BaseModel):
    mode: Literal["tutor", "generate", "scan"]
    exercise_id: str | None = Field(default=None, max_length=36)
    draft: str = Field(default="", max_length=10000)
    selection: str = Field(default="", max_length=2000)
    guidance: Literal["hint", "solution", "variant"] = "hint"


class AcceptPaper(BaseModel):
    part_id: str = Field(min_length=1, max_length=36)
    node_id: str = Field(min_length=1, max_length=36)
    file_ids: list[str] = Field(default_factory=list, max_length=20)
    confirmed: list[int] = Field(default_factory=list, max_length=30)
    scan: bool = False


class QuestionPresentation(BaseModel):
    illustration_file_id: str | None = None
    points: int = Field(default=5, ge=1, le=100)
    diagram: Diagram | None = None
    origin: str = ""
    title: str = ""
    originally_wrong: bool = False
    page: int | None = None
    layout: PaperLayout | None = None
    order: int | None = None
    handwriting: str = ""
