"""Bounded symbol reads and guarded edits using the existing native file worker."""
import ast
import difflib
from hashlib import sha256
import re

from app.core.errors import AppError

NAMES = ('desktop_file_outline','desktop_file_summary','desktop_read_symbol','desktop_file_diff','desktop_replace_symbol')


def definitions():
    descriptions = ('List top-level Python and simple JS/TS/HTML declarations and line ranges.',
                    'Summarize source size, digest and declaration counts.',
                    'Read one unique declaration. Use returned sha256 for changes.',
                    'Preview a replacement of a unique symbol without writing.',
                    'Replace one symbol with digest check. Preview first via desktop_file_diff.')
    fields = {'path':{'type':'string','minLength':1,'maxLength':1024},
              'symbol':{'type':'string','minLength':1,'maxLength':240},
              'expected_sha256':{'type':'string','pattern':'^[0-9a-f]{64}$'},
              'replacement':{'type':'string','maxLength':100000}}
    for name,description,n in zip(NAMES,descriptions,(1,1,2,4,4)):
        props = dict(list(fields.items())[:n])
        yield {'type':'function','function':{'name':name,'description':description,'parameters':{
            'type':'object','properties':props,'required':list(props),'additionalProperties':False}}}


def index(text,path):
    if path.lower().endswith('.py'):
        try:
            for node in ast.parse(text).body:
                if isinstance(node,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)):
                    yield node.name,min([node.lineno]+[d.lineno for d in node.decorator_list]),node.end_lineno
        except (SyntaxError,ValueError,RecursionError) as exc:
            raise AppError(422,'symbol_parse_error','Unable to parse this Python file') from exc
        return
    pattern = re.compile(r'^(?:export\s+)?(?:default\s+)?(?:async\s+)?(function\*?|class|const|let|var)\s+([\w$]+)')
    lines = text.splitlines()
    for pos,line in enumerate(lines):
        match = pattern.match(line)
        if not match:
            continue
        kind,name = match.groups()
        end = pos+1
        if not line.rstrip().endswith((';','}')):
            end = None
            for j in range(pos+1,min(len(lines),pos+3000)):
                if pattern.match(lines[j]) or '</script' in lines[j]:
                    break
                if re.fullmatch(r'};?\s*',lines[j]):
                    end = j+1
                    break
        yield name,pos+1,end


def execute(runtime,name,args,session,turn):
    from app.services import desktop_files,desktop_shell,desktop_code_files
    from jsonschema import Draft202012Validator
    schema = next(d['function']['parameters'] for d in definitions() if d['function']['name']==name)
    if not turn or not desktop_shell.enabled(runtime):
        raise AppError(403,'native_code_unavailable','Requires active desktop owner')
    if not Draft202012Validator(schema).is_valid(args):
        raise AppError(422,'symbol_invalid','Expected path and valid symbol options')
    runtime._require_workspace_session(session)
    path = args['path']
    _,raw = desktop_files.worker_request(runtime,session,'snapshot',path,limit_bytes=1024*1024)
    digest = sha256(raw).hexdigest()
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeError as exc:
        raise AppError(422,'symbol_encoding','Expected UTF-8 source') from exc
    if '\0' in text:
        raise AppError(422,'symbol_encoding','Expected UTF-8 source')
    lines = text.splitlines(keepends=True)
    rows = list(index(text,path))
    info = dict(path=path,sha256=digest,lines=len(lines),size_bytes=len(raw),declarations=len(rows))
    if name == NAMES[0]:
        info.update(symbols=rows[:160],truncated=len(rows)>160)
    if 'symbol' in args:
        matches = [(a,b) for sym,a,b in rows if sym==args['symbol']]
        if len(matches)!=1 or not matches[0][1]:
            raise AppError(409,'ambiguous_symbol','No unique range. Use desktop_grep and a bounded line read.')
        a,b = matches[0]
        old = ''.join(lines[a-1:b]).rstrip('\r\n')
        if len(old)>32000:
            raise AppError(422,'symbol_large',f'Use desktop_read_file lines {a} to {b}')
        info.update(start_line=a,end_line=b)
        if name==NAMES[2]:
            info['content']=old
        else:
            if digest!=args['expected_sha256']:
                raise AppError(409,'native_code_changed','Read the current source before editing')
            new = args['replacement']
            if name==NAMES[3]:
                info['diff']='\n'.join(difflib.unified_diff(old.splitlines(),new.splitlines(),lineterm=''))[:14000]
            else:
                if not path.lower().endswith('.py'):
                    raise AppError(409,'symbol_preview_only','JS ranges are estimates. Review the diff and apply an exact desktop_edit_file.')
                try:
                    ast.parse(''.join(lines[:a-1])+new+'\n'+''.join(lines[b:]))
                except (SyntaxError,ValueError,RecursionError) as exc:
                    raise AppError(422,'symbol_invalid','Replacement produces invalid source') from exc
                return desktop_code_files.execute(runtime,desktop_code_files.EDIT,
                    dict(path=path,old_text=old,new_text=new,expected_sha256=digest),session_id=session,turn_id=turn)
    return runtime._success(info,{'tool':name},[])
