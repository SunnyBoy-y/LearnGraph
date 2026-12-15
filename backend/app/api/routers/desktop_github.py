"""Local owner controls only. No repository, URL, method or permissions input."""
from typing import Literal

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field

from app.api.deps import AppSettings, SystemAdminContext
from app.services.desktop_github import manage

router = APIRouter(prefix='/desktop/github', tags=['desktop-github'])


class Login(BaseModel):
    model_config = ConfigDict(extra='forbid')
    client_id: str = Field(pattern=r'^[A-Za-z0-9]{20}$')


class Control(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['poll', 'refresh', 'disconnect']


@router.get('/status')
def status(context: SystemAdminContext, settings: AppSettings, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    return manage(context, settings)


@router.post('/login')
def login(body: Login, context: SystemAdminContext, settings: AppSettings, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    return manage(context, settings, 'start', body.client_id)


@router.post('/control')
def control(body: Control, context: SystemAdminContext, settings: AppSettings, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    return manage(context, settings, body.action)
