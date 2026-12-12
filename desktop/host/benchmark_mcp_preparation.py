"""Measure native worker phases using only a disposable profile and synthetic server."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import sys
import tempfile
import time


SERVER = '''import json,sys
for line in sys.stdin:
 m=json.loads(line)
 if m['method']=='server/discover':
  r={'supportedVersions':['2026-07-28'],'capabilities':{'tools':{}},'_meta':{'io.modelcontextprotocol/serverInfo':{'name':'synthetic-benchmark'}}}
 else:r={'content':[{'type':'text','text':'synthetic-benchmark-result'}]}
 print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r}),flush=True)
'''


def benchmark(bundle, repeats):
    sys.path.insert(0, str(bundle))
    from app.services import desktop_file_io, desktop_mcp
    samples = {}
    def measure(name, callback):
        started = time.monotonic()
        value = callback()
        samples.setdefault(name, []).append(round((time.monotonic()-started)*1000, 1))
        return value
    with tempfile.TemporaryDirectory(prefix='LearnGraphMcpBenchmark-') as scratch:
        root = Path(scratch)
        script = root/'synthetic.py'
        script.write_text(SERVER, encoding='utf-8')
        command = [sys.executable, '-u', str(script)]
        base = {'profile':str(root),'key':hashlib.sha256(b'benchmark').hexdigest(),
            'workspace_id':'synthetic','server_id':'synthetic','registered_command':command,
            'secret_settings':{'secret_provider':'environment','master_key':'synthetic-benchmark-only',
                'master_key_version':1,'keyring_service_name':'unused-synthetic','keyring_account_prefix':'unused-synthetic'}}
        value = {'workspace_id':'synthetic','server_id':'synthetic','command':command,
            'cwd':str(root),'environment':{'SYNTHETIC_KEY':'not-a-real-credential'}}
        result, _ = measure('write', lambda: desktop_file_io.mcp_request({**base,'action':'write','value':value},timeout=15))
        base['expected_hash'] = result['launch_spec_hash']
        for _ in range(repeats):
            measure('directory', lambda: desktop_file_io.mcp_request({'action':'directory','cwd':str(root)},timeout=15))
            metadata, _ = measure('metadata', lambda: desktop_file_io.mcp_request({**base,'action':'metadata'},timeout=15))
            assert metadata['environment_names'] == ['SYNTHETIC_KEY'] and 'not-a-real-credential' not in json.dumps(metadata)
            prepared, _ = measure('prepare', lambda: desktop_file_io.mcp_request({**base,'action':'prepare',
                'python':sys.executable,'search_path':os.environ.get('PATH','')},timeout=15))
            response = measure('execute', lambda: desktop_mcp.execute_native(command,
                {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'proof','arguments':{}}},
                cwd=root,environment={},timeout=5,max_bytes=65536,launch_proof=prepared['proof']))
            assert response['result']['content'][0]['text'] == 'synthetic-benchmark-result'
    return {'repeats':repeats,'milliseconds':samples,
        'median_ms':{name:round(statistics.median(values),1) for name,values in samples.items()}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle',type=Path,default=Path(__file__).resolve().parents[2]/'backend')
    parser.add_argument('--repeats',type=int,default=3,choices=range(1,6))
    arguments = parser.parse_args()
    print(json.dumps(benchmark(arguments.bundle.resolve(),arguments.repeats),sort_keys=True))
