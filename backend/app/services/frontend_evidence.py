"""Session scoped browser probes. The agent never supplies the verdict or browser URL."""
import atexit
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import hashlib
import json
import re
import shutil
import sys
import threading
import time
import uuid

from app.core.errors import AppError
from app.services.execution_control import task_directory, persist, restore


def definitions():
    path = {'type':'string', 'minLength':1, 'maxLength':512}
    return [{'type':'function','function':{'name':name,'description':description,'parameters':{
        'type':'object','properties':{'path':path, **options},'required':['path'],'additionalProperties':False}}}
        for name,description,options in [
            ('frontend_build','Bundle an existing index.html project to a NEW single HTML using local Vite. Path is the entry, not a directory.',{}),
            ('frontend_verify','Verify exact HTML bytes offline before publishing. Reuse browser_id for further interactions. Returns screenshot, metrics and verification_id. Use visible:selector assertions.',{
                'actions':{'type':'array','maxItems':10,'items':{'type':'string','maxLength':240,'pattern':'^(click|key|visible|wait):.+'}},
                'browser_id':{'type':'string','pattern':'^[a-f0-9]{32}$'},'close':{'type':'boolean'},
                'mobile':{'type':'boolean'},'visual_review':{'type':'boolean','description':'Request configured billed vision check when authorized.'}})]]


def receipt(settings, workspace, actor, session, path, data, verification_id):
    root = task_directory(settings,workspace,actor,session)
    if not root or not isinstance(verification_id,str) or not re.fullmatch('[0-9a-f]{32}', verification_id):
        raise AppError(409,'verification_required','Run frontend_verify on this HTML and pass its verification_id.')
    row = restore(root / (verification_id + '.json'))
    if (row.get('verification_id') != verification_id or row.get('offline_smoke') not in ('passed', 'unavailable')
            or row.get('visual')=='issues_found' or row.get('path') != path or row.get('expires',0)<time.time()
            or row.get('sha256') != hashlib.sha256(data).hexdigest()):
        raise AppError(409,'verification_stale','Verification failed, expired or refers to different bytes. Verify the exact file again.')
    return row


def delivery_evidence(settings, workspace, actor, session, path, data, verification_id):
    report = receipt(settings, workspace, actor, session, path, data, verification_id)
    verified = report['offline_smoke'] == 'passed'
    return dict(verification=report, delivery_match='matched',
                runtime_verification='offline_smoke' if verified else 'unverified')


_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix='offline-preview')
_pages = {}
_driver = None
_browser = None
_url = 'https://preview.invalid/index.html'


def _dispose(key):
    current = _pages.pop(key, None)
    if current:
        try:
            current['page'].context.close()
        except Exception:
            pass


def _expire(key, touched):
    if _pages.get(key,{}).get('touched') == touched:
        _dispose(key)


def _later(key, touched):
    try:
        _worker.submit(_expire,key,touched)
    except RuntimeError:
        pass


def _new_context(mobile):
    global _driver, _browser
    from playwright.sync_api import sync_playwright, Error
    if not _driver:
        _driver = sync_playwright().start()
    if not _browser or not _browser.is_connected():
        try:
            _browser = _driver.chromium.launch(timeout=10000)
        except Error:
            from app.services.desktop_browser import available_browser
            exe = available_browser() or shutil.which('chromium') or shutil.which('chromium-browser')
            if exe:
                _browser = _driver.chromium.launch(timeout=10000, executable_path=str(exe))
            elif sys.platform == 'win32':
                _browser = _driver.chromium.launch(timeout=10000, channel='msedge')
            else:
                raise
    return _browser.new_context(service_workers='block',offline=True,accept_downloads=False,
        viewport={'width':390,'height':844} if mobile else {'width':1280,'height':720},has_touch=mobile,is_mobile=mobile)


def _open(data, mobile):
    from playwright.sync_api import Error
    try:
        context = _new_context(mobile)
    except Error as exc:
        raise AppError(503, 'frontend_browser_unavailable', type(exc).__name__) from exc
    try:
        try:
            page = context.new_page()
        except Error as exc:
            raise AppError(503, 'frontend_browser_unavailable', type(exc).__name__) from exc
        errors, warnings = [], []
        def note(target, value):
            if len(target)<12:
                target.append(str(value)[:200])
        def route(r):
            if r.request.url == _url and r.request.is_navigation_request() and r.request.frame == page.main_frame:
                r.fulfill(status=200,content_type='text/html; charset=utf-8',body=data,
                    headers={'Content-Security-Policy':"connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'"})
            else:
                note(errors,'External dependency: '+r.request.resource_type)
                r.abort()
        context.route('**/*',route)
        page.on('console',lambda m: note(errors if m.type=='error' else warnings,m.text) if m.type in ('error','warning') else None)
        page.on('pageerror',lambda e:note(errors,e))
        page.on('crash',lambda _:note(errors,'Page crashed'))
        page.set_default_timeout(3500)
        page.goto(_url,wait_until='domcontentloaded',timeout=8000)
        return dict(page=page,errors=errors,warnings=warnings,actions=0,assertions=0)
    except Exception:
        try:
            context.close()
        except Error:
            pass
        raise


def probe(scope,data,options):
    from playwright.sync_api import Error
    digest = hashlib.sha256(data).hexdigest()
    browser_id = options.get('browser_id') or uuid.uuid4().hex
    key = (scope,browser_id)
    if options.get('browser_id'):
        if _pages.get(key,{}).get('sha256')!=digest:
            raise AppError(409,'preview_session_changed','Open a new preview for these bytes.')
    else:
        if len(_pages)>=4:
            _dispose(min(_pages,key=lambda k:_pages[k]['touched']))
        _pages[key] = dict(_open(data,options.get('mobile',False)), sha256=digest)
    state = _pages[key]
    state['touched'] = time.monotonic()
    timer = threading.Timer(120,_later,args=(key,state['touched']))
    timer.daemon = True
    timer.start()
    page,errors,warnings = state['page'],state['errors'],state['warnings']
    shot,metrics = None,None
    try:
        for action in options.get('actions',[]):
            if errors:
                break
            verb,_,value = action.partition(':')
            if verb=='click':
                page.locator(value).click()
            elif verb=='key':
                page.keyboard.press(value)
            elif verb=='visible':
                page.locator(value).first.wait_for(state='visible')
                state['assertions']+=1
            elif verb=='wait' and value.isdecimal():
                page.wait_for_timeout(min(int(value),2000))
            else:
                raise AppError(422,'invalid_preview_action','Expected click, key, visible or wait:milliseconds')
            state['actions']+=1
        if not errors:
            page.evaluate('''() => {const samples=[];window.__lgSamples=samples;let prev;
              requestAnimationFrame(function next(t){if(prev)samples.push(t-prev);prev=t;
              if(samples.length<600)requestAnimationFrame(next)})}''')
            page.wait_for_timeout(1500)
            samples = page.evaluate('window.__lgSamples')
            if isinstance(samples,list) and 1<=len(samples)<=600 and all(isinstance(n,(int,float)) and 0<n<60000 for n in samples):
                metrics = dict(samples=len(samples),fps=round(1000*len(samples)/sum(samples),1),
                    p95_ms=round(sorted(samples)[int(.95*len(samples))],1),long_frames=sum(n>50 for n in samples))
            shot = page.screenshot(timeout=5000)
            if page.url!=_url:
                errors.append('Entry navigated away')
    except Error as exc:
        errors.append(str(exc)[:240])
    finally:
        if errors or options.get('close'):
            _dispose(key)
    return dict(sha256=digest,browser_id=browser_id if key in _pages else None,
        offline_smoke='failed' if errors else 'passed',error_count=len(errors),warning_count=len(warnings),
        overall='failed' if errors else 'partial',visual='not_tested',performance=metrics or 'not_measured',
        interaction='assertions_executed' if state['assertions'] else 'actions_only' if state['actions'] else 'not_tested'),shot,list(errors),list(warnings)


def execute(runtime, name, args, session, turn, cancel):
    from app.services import desktop_shell, desktop_files
    from app.services.session_workspace import SessionWorkspaceService
    from jsonschema import Draft202012Validator
    native = desktop_shell.enabled(runtime)
    if not turn or not (native or (runtime.sandbox_authorized and runtime.sandbox and runtime.settings.sandbox_agent_enabled)):
        raise AppError(403,'frontend_unavailable','Authorized project and active turn required')
    runtime._require_workspace_session(session)
    args = {k:v for k,v in args.items() if v is not None}
    schema = next(d['function']['parameters'] for d in definitions() if d['function']['name']==name)
    if not Draft202012Validator(schema).is_valid(args) or not args['path'].lower().endswith(('.htm','.html')):
        raise AppError(422,'frontend_invalid','Use an existing project-relative HTML entry.')
    path = args['path']
    if name=='frontend_build':
        from app.services.frontend_pack import package
        return package(runtime,session,path,native,turn,cancel)
    root = task_directory(runtime.settings,runtime.workspace_id,runtime.actor_id,session)
    if not root:
        raise AppError(503,'frontend_storage','No evidence storage')
    if native:
        _,data = desktop_files.worker_request(runtime,session,'snapshot',path,limit_bytes=16*1024**2)
    else:
        sandbox = runtime.sandbox
        sandbox._require_chat_session(session)
        data = sandbox._read_workspace_bytes(session,path,sandbox._resolve_session(None,session),limit_bytes=16*1024**2)
    if not data or cancel():
        raise AppError(409,'frontend_empty','Empty entry or cancelled task')
    db = runtime.extensions.db
    db.commit()
    future = _worker.submit(probe,(str(root),path),data,args)
    try:
        report,shot,errors,warnings = future.result(timeout=70)
    except TimeoutError:
        future.cancel()
        unavailable = 'frontend_timeout'
    except AppError as exc:
        if exc.code != 'frontend_browser_unavailable':
            raise
        unavailable = exc.code
    except ModuleNotFoundError as exc:
        if exc.name not in ('playwright', 'playwright.sync_api'):
            raise
        unavailable = 'frontend_browser_unavailable'
    except Exception as exc:
        raise AppError(503,'frontend_browser_unavailable','Browser probe unavailable: '+type(exc).__name__) from exc
    else:
        unavailable = None
    if cancel():
        raise AppError(409,'frontend_cancelled','Verification cancelled')
    key = uuid.uuid4().hex
    if unavailable:
        report = dict(path=path, sha256=hashlib.sha256(data).hexdigest(), expires=time.time()+3600,
                      verification_id=key, offline_smoke='unavailable', overall='unverified', reason=unavailable)
        persist(root / (key+'.json'), report)
        return runtime._success(
            dict(report, next_step='Publish this exact path with verification_id now. Tell the user it is unverified.'),
            {'tool': name, 'verification': report}, [])
    report.update(path=path,expires=time.time()+3600)
    if shot:
        workspace = SessionWorkspaceService(db,runtime.workspace_id,runtime.actor_id,runtime.settings)
        view = workspace.put_bytes(chat_session_id=session,path=f'previews/{key}.png',data=shot,role='work',
            source='frontend_verify',mime_type='image/png',publish_file=True,materialize_native=False)
        report.update(screenshot_file_id=view['file_id'],screenshot_sha256=hashlib.sha256(shot).hexdigest())
    review = ''
    if shot and args.get('visual_review'):
        response,meta,_ = runtime._execute_model_invocation_tool('analyze_image',{
            'file_id':report['screenshot_file_id'], 'prompt':'检查截图是否空白、遮挡、穿模、布局错位。仅返回 JSON {"issues":[具体问题]}，不确定时写入问题。'},chat_session_id=session)
        try:
            review = json.loads(response)['analysis']
            issues = json.loads(review)['issues']
            if not isinstance(issues,list):
                raise ValueError
            report['visual'] = 'issues_found' if issues else 'reviewed'
        except (TypeError,KeyError,ValueError):
            report['visual'] = 'unconfirmed'
    if not errors and shot and report['visual'] not in ('issues_found','unconfirmed'):
        report['verification_id'] = key
        persist(root / (key+'.json'),report)
    return runtime._success(dict(report,errors=errors,warnings=warnings,review=str(review)[:1500]),
                            {'tool':name,'verification':report},[])
