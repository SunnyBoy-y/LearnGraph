"""Static ES Module serving and manifest endpoint for LearnGraph Runtime Libraries."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import FileResponse, JSONResponse

from app.api.deps import AppSettings
from app.services.runtime_libs import resolve_runtime_lib_asset, runtime_libs_manifest

router = APIRouter(prefix="/runtime-libs", tags=["runtime-libs"])

_CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
}


@router.options("/{asset_path:path}", include_in_schema=False)
def options_runtime_lib_asset(asset_path: str) -> Response:  # noqa: ARG001
    return Response(status_code=204, headers=_CORS_HEADERS)


@router.get("/manifest.json")
def get_runtime_libs_manifest(settings: AppSettings) -> JSONResponse:
    """Return the available offline Runtime Library Registry manifest."""
    return JSONResponse(
        content=runtime_libs_manifest(settings),
        headers={
            **_CORS_HEADERS,
            "Cache-Control": "public, max-age=60",
        },
    )


@router.get("/{asset_path:path}", include_in_schema=False)
def get_runtime_lib_asset(asset_path: str, settings: AppSettings) -> FileResponse:
    """Serve one pinned offline runtime library module or license file."""
    resolved = resolve_runtime_lib_asset(settings, asset_path)
    if resolved is None:
        raise HTTPException(status_code=404, detail="Runtime library asset not found")
    file_path, media_type = resolved
    return FileResponse(
        path=file_path,
        media_type=media_type,
        headers={
            **_CORS_HEADERS,
            "Cache-Control": "public, max-age=31536000, immutable",
        },
    )
