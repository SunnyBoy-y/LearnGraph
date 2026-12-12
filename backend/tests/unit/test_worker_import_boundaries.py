"""Worker-only imports must not initialize the HTTP stack or database models."""
import json
from pathlib import Path
import subprocess
import sys


def test_native_crypto_and_process_imports_do_not_load_http_or_database():
    root=Path(__file__).resolve().parents[2]
    code=(f'import sys,json;sys.path.insert(0,{str(root)!r});'
          'import app.services.mcp_secret_store,app.services.desktop_mcp_process;'
          "print(json.dumps({name:name in sys.modules for name in ['fastapi','app.core.database','app.domain.models']}))")
    result=subprocess.run([sys.executable,'-I','-c',code],capture_output=True,text=True,timeout=15)
    assert result.returncode==0,result.stderr
    assert json.loads(result.stdout)=={'fastapi':False,'app.core.database':False,'app.domain.models':False}


def test_app_error_keeps_the_existing_public_identity_and_http_response():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.core.app_error import AppError
    from app.core.errors import AppError as ExistingAppError,install_error_handlers
    assert AppError is ExistingAppError
    app=FastAPI()
    install_error_handlers(app)
    @app.get('/failure')
    def failure():
        raise AppError(409,'synthetic_failure','Preparation changed',{'phase':'prepare'})
    with TestClient(app) as client:
        result=client.get('/failure')
    assert result.status_code==409
    assert result.json()=={'error':{'code':'synthetic_failure','message':'Preparation changed','details':{'phase':'prepare'}}}
