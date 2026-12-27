import os
from pathlib import Path

import pytest

from app.services import skill_package as packages


@pytest.fixture
def source_tree(tmp_path, monkeypatch):
    spec = packages.OFFICIAL_SKILLS[0]
    root = tmp_path / spec.dir_name
    (root / 'references').mkdir(parents=True)
    (root / 'SKILL.md').write_text('# Original skill', encoding='utf-8')
    (root / 'references' / 'a.md').write_text('old middle text', encoding='utf-8')
    monkeypatch.setattr(packages, '_OFFICIAL_SKILLS_ROOT', tmp_path)
    packages._versioned_official_source.cache_clear()
    try:
        yield spec, root
    finally:
        packages._versioned_official_source.cache_clear()


def test_unchanged_versions_reuse_materialized_bytes_and_hashes(source_tree, monkeypatch):
    spec, _root = source_tree
    first = packages._official_source(spec)

    def unexpected_read(_path):
        raise AssertionError('Unchanged source versions must not be read or hashed again')

    monkeypatch.setattr(Path, 'read_bytes', unexpected_read)
    monkeypatch.setattr(packages, '_official_package_hash', unexpected_read)
    assert packages._official_source(spec) is first


def test_same_length_edit_is_not_hidden_by_a_newer_sibling(source_tree):
    spec, root = source_tree
    changed = root / 'references' / 'a.md'
    sibling = root / 'references' / 'z.md'
    sibling.write_text('newer sibling', encoding='utf-8')
    future = changed.stat().st_mtime_ns + 10_000_000_000
    os.utime(sibling, ns=(future, future))
    first = packages._official_source(spec)
    prior = changed.stat().st_mtime_ns
    changed.write_text('new middle text', encoding='utf-8')
    os.utime(changed, ns=(prior + 1_000_000, prior + 1_000_000))
    second = packages._official_source(spec)
    assert first[0]['references/a.md'] == b'old middle text'
    assert second[0]['references/a.md'] == b'new middle text'
    assert first[1:] != second[1:]


def test_additions_and_removals_invalidate_the_package(source_tree):
    spec, root = source_tree
    first = packages._official_source(spec)
    extra = root / 'references' / 'extra.md'
    extra.write_text('additional instructions', encoding='utf-8')
    added = packages._official_source(spec)
    assert 'references/extra.md' in added[0]
    assert added[1:] != first[1:]
    extra.unlink()
    removed = packages._official_source(spec)
    assert removed == first


def test_non_package_directories_are_not_traversed(source_tree):
    spec, root = source_tree
    for path in ['unrelated/data.md', 'scripts/node_modules/dependency/readme.md',
                 'references/.hidden/internal.md', 'scripts/__pycache__/ignored.md']:
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('not shipped', encoding='utf-8')
    assert set(packages._official_source(spec)[0]) == {'SKILL.md', 'references/a.md'}


def test_source_replacement_with_the_same_size_and_mtime_is_reloaded(source_tree):
    spec, root = source_tree
    path = root / 'references' / 'a.md'
    first = packages._official_source(spec)
    stamp = path.stat().st_mtime_ns
    replacement = root / 'replacement.tmp'
    replacement.write_text('new middle text', encoding='utf-8')
    os.utime(replacement, ns=(stamp, stamp))
    os.replace(replacement, path)
    assert packages._official_source(spec)[0]['references/a.md'] == b'new middle text'
    assert packages._official_source(spec)[1:] != first[1:]


def test_package_hash_order_is_portable():
    assert packages._official_package_hash({'SKILL.md': b'skill', 'examples/z.md': b'example'}) == packages._official_package_hash({'examples/z.md': b'example', 'SKILL.md': b'skill'})
