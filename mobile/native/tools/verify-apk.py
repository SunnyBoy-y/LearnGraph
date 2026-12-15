"""Verify the Android camera WebShell release against the current source tree."""
import json
from pathlib import Path
import sys
import zipfile


project = Path(__file__).resolve().parents[1]
apk = Path(sys.argv[1]).resolve()
version = json.loads((project.parent / 'package.json').read_text(encoding='utf-8'))['version']
metadata = json.loads((apk.parent / 'output-metadata.json').read_text(encoding='utf-8'))
entry = next(item for item in metadata['elements'] if item['outputFile'] == apk.name)
if metadata['applicationId'] != 'com.learngraph.mobile' or metadata['variantName'] != 'compact':
    sys.exit('Expected the LearnGraph Compact package')
if entry['versionName'] != version or entry['versionCode'] < 45:
    sys.exit('Android package version must match the mobile release line')

assets = project / 'app/src/main/assets'
with zipfile.ZipFile(apk) as archive:
    if any(name.startswith('assets/renderer/') for name in archive.namelist()):
        sys.exit('Found the retired bundled renderer')
    abis = {name.split('/')[1] for name in archive.namelist() if name.startswith('lib/')}
    if abis != {'arm64-v8a'}:
        sys.exit(f'Unexpected architectures: {abis}')
    for bridge in ('native-connection-menu.js', 'native-navigation.js', 'native-speech.js', 'native-download.js'):
        if archive.read(f'assets/{bridge}') != (assets / bridge).read_bytes():
            sys.exit(f'Outdated bridge: {bridge}')
    if not any(b'BatchPhotoActivity' in archive.read(name) for name in archive.namelist() if name.endswith('.dex')):
        sys.exit('Camera activity missing')
print(f"LearnGraph camera APK {version} ({entry['versionCode']}) ARM64 verified")
