from __future__ import annotations

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse


from sqlalchemy.exc import OperationalError, TimeoutError as SQLAlchemyTimeoutError
from app.core.app_error import AppError


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def handle_validation(request: Request, exc: RequestValidationError) -> JSONResponse:
        body = exc.body
        path = request.url.path.rstrip("/")
        if (path.endswith(("/location/weather", "/auth/register", "/auth/login", "/auth/change-password",
                           "/auth/delete-account", "/users", "/reset-password", "/mcp/servers",
                           "/native-launch-spec", "/usage/prices/sub2api"))
                or "/mcp/servers/" in path or isinstance(body, dict) and "client_location" in body):
            # Validation inputs can include a parent object with location or credentials.
            details = [{key: error[key] for key in ("loc", "msg", "type")} for error in exc.errors()]
            return JSONResponse(status_code=422, content={"detail": details}, headers={"Cache-Control": "no-store"})
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(AppError)
    async def handle_app_error(_: Request, exc: AppError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content=jsonable_encoder(
                {
                    "error": {
                        "code": exc.code,
                        "message": exc.message,
                        "details": exc.details,
                    }
                },
                custom_encoder={Exception: str},
            ),
        )

    @app.exception_handler(SQLAlchemyTimeoutError)
    async def handle_db_pool_timeout(_: Request, exc: SQLAlchemyTimeoutError) -> JSONResponse:
        return JSONResponse(
            status_code=503,
            headers={"Retry-After": "1"},
            content={
                "error": {
                    "code": "database_busy",
                    "message": "数据库当前繁忙，请稍后重试。",
                    "details": {"reason": "pool_timeout"},
                }
            },
        )

    @app.exception_handler(OperationalError)
    async def handle_db_operational_error(_: Request, exc: OperationalError) -> JSONResponse:
        from app.core.database import _is_sqlite_locked_error

        if _is_sqlite_locked_error(exc):
            return JSONResponse(
                status_code=503,
                headers={"Retry-After": "1"},
                content={
                    "error": {
                        "code": "database_busy",
                        "message": "数据库正在处理其他写入，请稍后重试。",
                        "details": {"reason": "database_locked"},
                    }
                },
            )
        raise exc
