from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Query

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.reflections import (
    ReflectionCalendarResponse,
    ReflectionCandidatesConfirmRequest,
    ReflectionCandidatesConfirmResponse,
    ReflectionFollowupRequest,
    ReflectionFollowupResponse,
    ReflectionGenerateRequest,
    ReflectionNotesUpdateRequest,
    ReflectionPeriodType,
    ReflectionPreferenceUpdateRequest,
    ReflectionPreferenceView,
    ReflectionReportDetailView,
    ReflectionReportSummaryView,
    ReflectionShareRequest,
    ReflectionShareResponse,
    ReflectionStrategyActionResponse,
    ReflectionTimelineResponse,
)
from app.services.reflections import ReflectionService

router = APIRouter(prefix="/reflections", tags=["reflections"])


def _service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> ReflectionService:
    return ReflectionService(
        db,
        context.workspace.id,
        context.principal.user_id,
        settings,
    )


@router.get("/preferences", response_model=ReflectionPreferenceView)
def get_reflection_preferences(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionPreferenceView:
    return _service(db, context, settings).get_preferences()


@router.put("/preferences", response_model=ReflectionPreferenceView)
def update_reflection_preferences(
    payload: ReflectionPreferenceUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionPreferenceView:
    return _service(db, context, settings).update_preferences(payload)


@router.get("/calendar", response_model=ReflectionCalendarResponse)
def get_reflection_calendar(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    year: int | None = Query(default=None, ge=2000, le=2100),
    month: int | None = Query(default=None, ge=1, le=12),
) -> ReflectionCalendarResponse:
    now = datetime.now(timezone.utc)
    return _service(db, context, settings).get_calendar(
        year=year or now.year,
        month=month or now.month,
    )


@router.get("/timeline", response_model=ReflectionTimelineResponse)
def get_reflection_timeline(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    limit: int = Query(default=30, ge=1, le=60),
) -> ReflectionTimelineResponse:
    return _service(db, context, settings).get_timeline(limit=limit)


@router.get("", response_model=list[ReflectionReportSummaryView])
def list_reflections(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    period_type: ReflectionPeriodType | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=100),
) -> list[ReflectionReportSummaryView]:
    return _service(db, context, settings).list_reports(period_type=period_type, limit=limit)


@router.post("/generate", response_model=ReflectionReportDetailView)
def generate_reflection(
    payload: ReflectionGenerateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionReportDetailView:
    return _service(db, context, settings).generate(payload)


@router.get("/{report_id}", response_model=ReflectionReportDetailView)
def get_reflection(
    report_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionReportDetailView:
    return _service(db, context, settings).get_report(report_id)


@router.patch("/{report_id}/notes", response_model=ReflectionReportDetailView)
def update_reflection_notes(
    report_id: str,
    payload: ReflectionNotesUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionReportDetailView:
    return _service(db, context, settings).update_notes(report_id, payload)


@router.post("/{report_id}/candidates/confirm", response_model=ReflectionCandidatesConfirmResponse)
def confirm_reflection_candidates(
    report_id: str,
    payload: ReflectionCandidatesConfirmRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionCandidatesConfirmResponse:
    return _service(db, context, settings).confirm_candidates(report_id, payload.candidate_ids)


@router.post("/{report_id}/candidates/{candidate_id}/dismiss", response_model=ReflectionReportDetailView)
def dismiss_reflection_candidate(
    report_id: str,
    candidate_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionReportDetailView:
    return _service(db, context, settings).dismiss_candidate(report_id, candidate_id)


@router.post("/{report_id}/follow-up", response_model=ReflectionFollowupResponse)
def create_reflection_followup(
    report_id: str,
    payload: ReflectionFollowupRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionFollowupResponse:
    return _service(db, context, settings).create_followup_session(report_id, payload.prompt)


@router.post("/{report_id}/share", response_model=ReflectionShareResponse)
def share_reflection(
    report_id: str,
    payload: ReflectionShareRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionShareResponse:
    return _service(db, context, settings).share_report(
        report_id,
        channel=payload.channel,
        custom_text=payload.custom_text,
    )


@router.post(
    "/{report_id}/strategies/{changeset_id}/apply",
    response_model=ReflectionStrategyActionResponse,
)
def apply_reflection_strategy(
    report_id: str,
    changeset_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionStrategyActionResponse:
    return _service(db, context, settings).apply_strategy_proposal(report_id, changeset_id)


@router.post(
    "/{report_id}/strategies/{changeset_id}/rollback",
    response_model=ReflectionStrategyActionResponse,
)
def rollback_reflection_strategy(
    report_id: str,
    changeset_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ReflectionStrategyActionResponse:
    return _service(db, context, settings).rollback_strategy_proposal(report_id, changeset_id)
