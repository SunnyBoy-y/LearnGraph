from pathlib import Path
import json
import struct
import sys
import tempfile

import numpy as np
import pandas as pd
import pandas.testing
import pymupdf
from PIL import Image
from lxml import etree
from greenlet import greenlet
from zoneinfo import ZoneInfo
from lark_oapi.ws import Client
from playwright.sync_api import sync_playwright
import jsonschema
import regex
from tld import get_tld

assert struct.calcsize('P') * 8 == int(sys.argv[1])
with tempfile.TemporaryDirectory(prefix='lgcompact-runtime-') as scratch:
    root = Path(scratch)
    document = pymupdf.open()
    page = document.new_page()
    page.insert_text((72, 72), 'Compression smoke proof')
    document.save(root / 'proof.pdf')
    document.close()
    with pymupdf.open(root / 'proof.pdf') as pdf:
        assert 'Compression smoke proof' in pdf[0].get_text()
        assert len(pdf[0].get_pixmap().samples) > 0
    frame = pd.DataFrame({'name': ['native'], 'value': [42]})
    frame.to_excel(root / 'proof.xlsx', index=False)
    pandas.testing.assert_frame_equal(frame, pd.read_excel(root / 'proof.xlsx'))
    assert np.allclose(np.linalg.inv(np.eye(2)), np.eye(2))
    image = Image.new('RGB', (16, 16), (20, 40, 60))
    image.save(root / 'proof.png')
    with Image.open(root / 'proof.png') as restored:
        assert restored.getpixel((0, 0)) == (20, 40, 60)
    assert etree.fromstring(b'<proof value="42"/>').get('value') == '42'
    assert greenlet(lambda: 17).switch() == 17
    assert ZoneInfo('Asia/Shanghai').key == 'Asia/Shanghai'
    assert Client is not None
    jsonschema.validate({'value': 42}, {'type': 'object'})
    assert regex.fullmatch(r'\p{L}+', 'native') is not None
    assert get_tld('https://example.com') == 'com'
    with sync_playwright() as browser_driver:
        assert browser_driver.chromium.name == 'chromium'
print(json.dumps({'bits': struct.calcsize('P') * 8, 'pdf_text_and_raster': True,
    'spreadsheet_roundtrip': True, 'pandas_testing': True, 'numpy_linalg': True,
    'image_and_xml': True, 'greenlet': True, 'timezone': True, 'feishu_sdk': True,
    'playwright_driver': True, 'jsonschema_regex_tld': True}))
