"""Exercise the actual attachment decoder after Windows payload compaction."""
from base64 import b64decode
from io import BytesIO

from pillow_heif import HeifImageFile


# A 64x64 RGB (32, 162, 76) tile encoded with pillow-heif at quality 95.
# Decoding a fixed sample does not require shipping an HEVC encoder.
sample = b64decode(
    'AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0'
    'AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABegABAAAAAAAAAB4AAAAjaWluZgAAAAAA'
    'AQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAAAAC3aXBjbwAAAHhodmND'
    'AQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQArQgE'
    'BA3AAAAMAkAAAAwAAAwAeoCCBBZbqSSmubgIaDAgAAAMAyAAAAwAIQGIAAQAHRAHBcrAiQAAAABNjb2xy'
    'bmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAXaXBtYQAAAAAAAA'
    'ABAAEEgQIDBAAAACZtZGF0AAAAGigBrwa4Y7Dc/2k3///ftX//9t8af+IjaD/A'
)
with HeifImageFile(BytesIO(sample)) as image:
    assert image.size == (64, 64)
    pixel = image.convert('RGB').getpixel((20, 30))
    assert all(abs(a - b) <= 5 for a, b in zip(pixel, (32, 162, 76), strict=True)), pixel
print('HEIC decode verified')
