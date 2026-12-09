import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/workspace_import.dart';

void main() {
  test('converts an upstream workspace-export 1.0 ZIP and validates desktop schema', () {
    final zip = _fixture();
    final result = WorkspaceImporter.decode(zip);
    LocalStore.validateJson(result.data);
    expect(result.data['version'], 1);
    expect((result.data['graphs'] as List).single['nodes'], hasLength(1));
    expect((result.data['graphs'] as List).single['edges'], hasLength(1));
    expect((result.data['sessions'] as List).single['messages'], hasLength(2));
    expect(result.data['exercises'], hasLength(1));
    expect(result.data['attempts'], hasLength(1));
    expect(result.data['resources'], hasLength(1));
    expect((result.data['resources'] as List).single['content'], '课件提取文字');
    expect(
      (result.data['memories'] as List).single['content'],
      contains('记住这个要点'),
    );
    expect(
      (result.data['reflections'] as List).single['content'],
      contains('本周学会了'),
    );
    expect(result.data['goals'], hasLength(1));
    expect(result.data['slots'], isEmpty);
    expect(result.summary['graphs'], 1);
    expect(result.warnings, isNotEmpty);
    expect(result.warnings.join('\n'), contains('原附件保存在 imports 源包中'));
  });

  test(
    'rejects ordinary JSON and invalid input rather than importing empty data',
    () {
      expect(
        () => WorkspaceImporter.decode(utf8.encode('{}')),
        throwsFormatException,
      );
      expect(() => WorkspaceImporter.decode([1, 2, 3]), throwsFormatException);
    },
  );

  test('rejects unsafe ZIP path even when checksums are valid', () {
    final zip = _fixture(unsafePath: true);
    expect(() => WorkspaceImporter.decode(zip), throwsFormatException);
  });

  test('normalizes letter answer keys to desktop option text', () {
    final result = WorkspaceImporter.decode(
      _fixture(answerKey: 'A', response: 'B'),
    );
    LocalStore.validateJson(result.data);
    expect((result.data['exercises'] as List).single['answer'], '是');
    expect((result.data['attempts'] as List).single['response'], '否');
    expect((result.data['attempts'] as List).single['correct'], isTrue);
    expect(result.warnings.join('\n'), contains('字母答案'));
  });

  test('skips unsupported question types with an explicit warning', () {
    final result = WorkspaceImporter.decode(
      _fixture(questionType: 'multiple_choice'),
    );
    LocalStore.validateJson(result.data);
    expect(result.data['exercises'], isEmpty);
    expect(result.data['attempts'], isEmpty);
    expect(result.warnings.join('\n'), contains('未支持题型'));
  });

  test('rejects unsupported export versions', () {
    expect(
      () => WorkspaceImporter.decode(_fixture(schema: '2.0')),
      throwsFormatException,
    );
  });

  test('rejects incorrect SHA-256 and cross-workspace rows', () {
    expect(
      () => WorkspaceImporter.decode(_fixture(badHash: true)),
      throwsFormatException,
    );
    expect(
      () => WorkspaceImporter.decode(_fixture(wrongWorkspace: true)),
      throwsFormatException,
    );
  });

  test('rejects excessive ZIP entry count before decoding payloads', () {
    final bytes = Uint8List.fromList(_fixture());
    final view = ByteData.sublistView(bytes);
    final end = bytes.length - 22;
    view.setUint16(end + 8, WorkspaceImporter.maxEntries + 1, Endian.little);
    view.setUint16(end + 10, WorkspaceImporter.maxEntries + 1, Endian.little);
    expect(() => WorkspaceImporter.decode(bytes), throwsFormatException);
  });

  test('rejects excessive declared entry size before decompressing', () {
    final bytes = Uint8List.fromList(_fixture());
    final view = ByteData.sublistView(bytes);
    final end = bytes.length - 22;
    final directory = view.getUint32(end + 16, Endian.little);
    view.setUint32(
      directory + 24,
      WorkspaceImporter.maxEntryBytes + 1,
      Endian.little,
    );
    expect(() => WorkspaceImporter.decode(bytes), throwsFormatException);
  });
}

List<int> _fixture({
  bool unsafePath = false,
  String schema = WorkspaceImporter.schemaVersion,
  String answerKey = '是',
  String response = '是',
  String questionType = 'single_choice',
  bool badHash = false,
  bool wrongWorkspace = false,
}) {
  const format = WorkspaceImporter.format;
  final archive = Archive();
  final manifestTables = <Map<String, dynamic>>[];
  void addTable(String table, List<Map<String, dynamic>> records) {
    final path = unsafePath && table == 'goals'
        ? 'data/../goals.json'
        : 'data/$table.json';
    final payload = utf8.encode(
      const JsonEncoder.withIndent('  ').convert({
            'format': format,
            'schema_version': schema,
            'table': table,
            'records': records,
          }) +
          '\n',
    );
    archive.addFile(ArchiveFile(path, payload.length, payload));
    manifestTables.add({
      'name': table,
      'path': path,
      'record_count': records.length,
      'sha256': badHash ? '0' * 64 : sha256.convert(payload).toString(),
    });
  }

  Map<String, dynamic> row(String id, Map<String, dynamic> values) => {
    'id': id,
    'workspace_id': wrongWorkspace ? 'other-workspace' : 'ws-fixture',
    ...values,
  };
  addTable('goals', [
    row('goal-1', {
      'title': 'Dart 入门',
      'raw_prompt': '掌握 Dart 基础',
      'intent': '写 Flutter 应用',
      'desired_outcome': '能创建应用',
      'time_limit': '两周',
      'deadline_at': '2026-12-31T00:00:00+00:00',
      'created_at': '2026-12-01T00:00:00+00:00',
    }),
  ]);
  addTable('graphs', [
    row('graph-1', {
      'goal_id': 'goal-1',
      'title': 'Dart',
      'created_at': '2026-12-01T00:00:00+00:00',
    }),
  ]);
  addTable('graph_nodes', [
    row('node-1', {
      'graph_id': 'graph-1',
      'label': '类型',
      'description': '静态类型系统',
      'node_type': 'concept',
      'mastery_stars': 3,
      'created_at': '2026-12-01T00:00:00+00:00',
    }),
  ]);
  addTable('graph_edges', [
    row('edge-1', {
      'graph_id': 'graph-1',
      'source_node_id': 'node-1',
      'target_node_id': 'node-1',
      'relation': 'related',
      'created_at': '2026-12-01T00:00:00+00:00',
    }),
  ]);
  addTable('chat_sessions', [
    row('session-1', {
      'title': '类型问题',
      'goal_id': 'goal-1',
      'graph_id': 'graph-1',
      'context_capsule': {'current_node_id': 'node-1'},
      'updated_at': '2026-12-02T00:00:00+00:00',
      'created_at': '2026-12-01T00:00:00+00:00',
    }),
  ]);
  addTable('messages', [
    row('msg-1', {
      'session_id': 'session-1',
      'role': 'user',
      'status': 'completed',
      'content': '什么是类型？',
      'parts': [],
      'provider_trace': {},
      'created_at': '2026-12-02T00:00:00+00:00',
    }),
    row('msg-2', {
      'session_id': 'session-1',
      'role': 'assistant',
      'status': 'completed',
      'content': '类型约束值。',
      'parts': [],
      'provider_trace': {'model': 'local-model'},
      'created_at': '2026-12-02T00:00:01+00:00',
    }),
  ]);
  addTable('exercises', [
    row('exercise-1', {
      'node_id': 'node-1',
      'question_type': questionType,
      'prompt': 'Dart 是静态类型语言吗？',
      'options': ['是', '否'],
      'answer_key': answerKey,
      'explanation': '编译期检查',
      'created_at': '2026-12-02T00:00:00+00:00',
    }),
  ]);
  addTable('answer_records', [
    row('attempt-1', {
      'exercise_id': 'exercise-1',
      'answer': response,
      'is_correct': true,
      'feedback': '正确',
      'created_at': '2026-12-02T00:00:01+00:00',
    }),
  ]);
  addTable('files', [
    row('file-1', {
      'original_name': '课程.txt',
      'object_key': 'private/key',
      'mime_type': 'text/plain',
      'size_bytes': 20,
      'sha256': 'a' * 64,
      'created_at': '2026-12-02T00:00:00+00:00',
    }),
  ]);
  addTable('file_text_chunks', [
    row('chunk-1', {
      'file_id': 'file-1',
      'ordinal': 0,
      'locator': 'page:1',
      'content': '课件提取文字',
      'content_hash': 'b' * 64,
      'created_at': '2026-12-02T00:00:00+00:00',
    }),
  ]);
  addTable('memory_records', [
    row('memory-1', {
      'title': '类型记忆',
      'source': 'user',
      'zone': 'topics',
      'record_kind': 'semantic_memory',
      'relative_path': 'topics/memory-1.md',
      'structured_payload': {},
      'deleted_at': null,
      'content_destroyed_at': null,
      'state': 'active',
      'created_at': '2026-12-02T00:00:00+00:00',
    }),
  ]);
  addTable('reflection_reports', [
    row('reflection-1', {
      'period_type': 'weekly',
      'period_key': '2026-W49',
      'headline': '本周回顾',
      'summary': '本周学会了类型基础。',
      'roast_text': '',
      'reflection_text': '继续实践',
      'letter_text': '',
      'manual_notes_text': '',
      'report_json': {},
      'created_at': '2026-12-07T00:00:00+00:00',
    }),
  ]);
  final memory = utf8.encode('# 类型记忆\n记住这个要点：值的类型在编译期检查。\n');
  archive.addFile(
    ArchiveFile('memory/topics/memory-1.md', memory.length, memory),
  );
  final fileBytes = utf8.encode('attachment bytes');
  archive.addFile(
    ArchiveFile('uploads/file-1/课程.txt', fileBytes.length, fileBytes),
  );
  final manifest = <String, dynamic>{
    'format': format,
    'schema_version': schema,
    'exported_at': '2026-12-09T00:00:00+00:00',
    'workspace': {
      'id': 'ws-fixture',
      'name': '样本空间',
      'description': '',
      'kind': 'personal',
      'created_at': '2026-12-01T00:00:00+00:00',
      'updated_at': '2026-12-09T00:00:00+00:00',
    },
    'tables': manifestTables,
    'files': [
      {
        'file_id': 'file-1',
        'original_name': '课程.txt',
        'path': 'uploads/file-1/课程.txt',
        'size_bytes': fileBytes.length,
        'sha256': sha256.convert(fileBytes).toString(),
      },
    ],
    'memory': [
      {
        'path': 'memory/topics/memory-1.md',
        'relative_path': 'topics/memory-1.md',
        'size_bytes': memory.length,
        'sha256': sha256.convert(memory).toString(),
      },
    ],
    'counts': {
      'tables': manifestTables.length,
      'records': 12,
      'files': 1,
      'file_bytes': fileBytes.length,
      'memory_files': 1,
      'memory_bytes': memory.length,
    },
    'privacy': {
      'credentials_included': false,
      'authentication_records_included': false,
      'encrypted_recovery_material_included': false,
      'absolute_paths_included': false,
    },
  };
  final manifestBytes = utf8.encode(
    const JsonEncoder.withIndent('  ').convert(manifest) + '\n',
  );
  archive.addFile(
    ArchiveFile('manifest.json', manifestBytes.length, manifestBytes),
  );
  return ZipEncoder().encode(archive)!;
}
