#!/usr/bin/env python3
"""Build a frontend project offline (Vite/React/Vue/HTML) using the image's
pre-installed /node_modules. Never runs npm install.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path


def _safe(value: str) -> Path:
    path = Path(value)
    if path.is_absolute() or ".." in path.parts or "." in path.parts:
        raise RuntimeError("path must stay inside the sandbox workspace")
    return path


def _run(argv: list[str], cwd: Path) -> None:
    completed = subprocess.run(argv, capture_output=True, text=True, cwd=cwd, timeout=170, check=False)
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()[:1500]
        raise RuntimeError(f"{' '.join(argv)} failed (exit {completed.returncode}): {detail}")


def build(root: Path, overwrite: bool) -> Path:
    if not root.is_dir():
        raise RuntimeError(f"project directory not found: {root}")
    index = root / "index.html"
    if index.is_file() and not (root / "package.json").is_file():
        # Plain single-file HTML: no build step; treat the file itself as dist.
        dist = root / "dist"
        if dist.exists():
            if not overwrite:
                raise RuntimeError("dist exists; pass --overwrite to replace")
            shutil.rmtree(dist)
        dist.mkdir(parents=True, exist_ok=True)
        shutil.copy2(index, dist / "index.html")
        return dist
    if not (root / "package.json").is_file():
        raise RuntimeError("no package.json; scaffold a project first (scaffold_vite.py)")
    if not (root / "node_modules").exists() and not Path("/node_modules").is_dir():
        raise RuntimeError("node_modules missing; cannot build offline (no npm install allowed)")
    npm = shutil.which('npm.cmd' if sys.platform == 'win32' else 'npm')
    if not npm:
        raise RuntimeError('Building a Vite project requires Node.js and npm on PATH')
    _run([npm, 'run', 'build'], cwd=root)
    dist = root / "dist"
    if not (dist / "index.html").is_file():
        raise RuntimeError("build produced no dist/index.html")
    return dist


def bundle(root, overwrite):
    out = root / 'single'
    if not (root / 'index.html').is_file() or not root.resolve().is_relative_to(Path.cwd().resolve()):
        raise RuntimeError('Expected workspace project with index.html')
    if out.is_symlink() or (out.exists() and not overwrite):
        raise RuntimeError('Use --overwrite only for an existing single build')
    out.mkdir(exist_ok=True)
    target = out / 'index.html'
    if target.is_symlink() or any(p != target for p in out.iterdir()):
        raise RuntimeError('Expected a dedicated output directory')
    _run(['node', '--input-type=module', '-e', bundle_script()], cwd=root)
    return out


def bundle_script(output=None):
    script = r'''
import {build} from 'vite';
import {writeFileSync,mkdirSync} from 'node:fs';
const {output} = await build({configFile:false,envFile:false,base:'./',publicDir:false,
  logLevel:'error',build:{write:false,modulePreload:false,assetsInlineLimit:1e8,
    cssCodeSplit:false,rollupOptions:{output:{inlineDynamicImports:true}}}});
let html = String(output.find(f=>f.fileName==='index.html').source);
for(const f of output){
  if(f.fileName==='index.html') continue;
  const js=f.type==='chunk';
  if(!js && !f.fileName.endsWith('.css')) throw Error('Unexpected asset: '+f.fileName);
  const re = js ? /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi : /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  let found=false;
  html=html.replace(re,(tag,url)=>{
    if(url.replace(/^\.\//,'')!==f.fileName) return tag;
    found=true;
    return js ? '<script type="module">'+f.code.replace(/<\/script/gi,'<\\/script')+'</script>'
              : '<style>'+String(f.source).replace(/<\/style/gi,'<\\/style')+'</style>';
  });
  if(!found) throw Error('Unreferenced chunk: '+f.fileName);
}
if(/<(?:script|img|iframe|audio|video|link)\b[^>]*\b(?:src|href)\s*=\s*(?!["']?data:)/i.test(html))
  throw Error('External asset remains. Use local module scripts and inline resources.');
writeFileSync('single/index.html',html);
'''
    if output:
        dest = json.dumps(output)
        return script.replace("writeFileSync('single/index.html',html);",
            "mkdirSync("+dest+");writeFileSync("+dest+"+'/index.html',html,{flag:'wx'});")
    return script


def verify(index, ready, actions):
    try:
        from playwright.sync_api import sync_playwright, Error
    except ImportError as exc:
        raise RuntimeError('Python Playwright is unavailable. Run frontend_verify on the generated single/index.html.') from exc
    path = index.resolve(strict=True)
    if not path.is_relative_to(Path.cwd().resolve()):
        raise RuntimeError('Expected a workspace entry')
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    errors, warnings = [], []
    report = dict(sha256=digest, errors=errors, warnings=warnings, visual='not_tested',
                  interaction='not_tested', performance='not_tested', overall='partial')
    def record(items, text):
        if len(items) < 8:
            items.append(str(text)[:240])
    with sync_playwright() as pw:
        if sys.platform in {'win32', 'darwin'}:
            channels = ('msedge', 'chrome') if sys.platform == 'win32' else ('chrome', 'msedge')
            for channel in (*channels, None):
                try:
                    browser = pw.chromium.launch(channel=channel, timeout=8000)
                    break
                except Error:
                    continue
            else:
                raise RuntimeError('Verification requires Chrome, Edge or Playwright Chromium')
        else:
            browser = pw.chromium.launch(executable_path=shutil.which('chromium'))
        try:
            page = browser.new_page(offline=True, service_workers='block')
            page.set_default_timeout(5000)
            page.on('pageerror', lambda e: record(errors,e))
            page.on('console', lambda m: record(errors if m.type=='error' else warnings,m.text)
                    if m.type in ('error','warning') else None)
            page.on('requestfailed', lambda r: record(errors,r.failure or 'resource failed'))
            page.on('response', lambda r: record(errors, f'HTTP {r.status}') if r.status>=400 else None)
            page.on('request', lambda r: record(errors,'external dependency') if r.url.startswith(('http:', 'https:', 'file:')) and r.url!=path.as_uri() else None)
            page.goto(path.as_uri(),wait_until='domcontentloaded')
            if ready and not errors:
                page.locator(ready).first.wait_for(state='visible')
            for action in actions:
                if errors:
                    break
                kind, _, value = action.partition(':')
                if kind=='click':
                    page.locator(value).click()
                elif kind=='key':
                    page.keyboard.press(value)
                elif kind=='visible':
                    page.locator(value).first.wait_for(state='visible')
                else:
                    raise RuntimeError('Use click:selector, key:Enter or visible:selector')
                report['interaction']='actions_executed'
            if not errors:
                page.evaluate('''() => {window.__lgFrames=[]; let last; requestAnimationFrame(function tick(t){
                    if(last) window.__lgFrames.push(t-last);last=t;if(window.__lgFrames.length<600)requestAnimationFrame(tick)})}''')
                page.wait_for_timeout(1500)
                frames = page.evaluate('window.__lgFrames')
                if frames and sum(frames)>0:
                    report['performance'] = dict(samples=len(frames),fps=round(1000*len(frames)/sum(frames),1),
                        p95_ms=round(sorted(frames)[int(.95*len(frames))],1), long_frames=sum(t>50 for t in frames))
                shot = path.parent.parent / ('preview-'+digest[:16]+'.png')
                if shot.parent.is_relative_to(Path.cwd().resolve()) and not shot.is_symlink():
                    shot.write_bytes(page.screenshot())
                    report['screenshot'] = str(shot.relative_to(Path.cwd().resolve()))
        except Error as exc:
            record(errors,exc)
        finally:
            browser.close()
    if hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
        record(errors,'Entry changed during verification')
    report['offline_smoke'] = 'failed' if errors else 'passed'
    if errors:
        report['overall']='failed'
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Build a frontend project offline.")
    parser.add_argument("--dir", required=True, help="workspace-relative project directory")
    parser.add_argument("--overwrite", action="store_true")
    parser.add_argument('--single-html', action='store_true')
    parser.add_argument('--verify', action='store_true')
    parser.add_argument('--ready', default='')
    parser.add_argument('--action', action='append', default=[])
    args = parser.parse_args()
    root = _safe(args.dir)
    if args.verify and not args.single_html:
        parser.error('--verify requires --single-html')
    dist = bundle(root, args.overwrite) if args.single_html else build(root, args.overwrite)
    if args.verify:
        report = verify(dist / 'index.html', args.ready, args.action)
        print(json.dumps(dict(report, entry=str(dist / 'index.html'))))
        return int(bool(report['errors']))
    files = sorted(str(p.relative_to(dist)) for p in dist.rglob("*") if p.is_file())
    hashes = {}
    for rel in files:
        hashes[rel] = hashlib.sha256((dist / rel).read_bytes()).hexdigest()
    print(
        json.dumps(
            {
                "status": "ok",
                "dir": str(root),
                "dist": str(dist),
                "files": files,
                "file_count": len(files),
                "sha256": hashes,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as exc:
        print(json.dumps({"status": "error", "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1) from exc
