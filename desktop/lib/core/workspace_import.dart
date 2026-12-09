import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:crypto/crypto.dart';

/// 仅在内存中读取导出，不解压、不访问网络或文件系统。
class WorkspaceImportResult {
  WorkspaceImportResult({required this.data, required this.warnings});
  final Map<String, dynamic> data;
  final List<String> warnings;
  Map<String, int> get summary => {
    for (final key in const [
      'graphs',
      'sessions',
      'exercises',
      'attempts',
      'resources',
      'memories',
      'reflections',
      'goals',
      'slots',
    ])
      key: (data[key] as List).length,
  };
}

class WorkspaceImporter {
  static const format = 'learngraph.workspace-export';
  static const schemaVersion = '1.0';
  static const maxInputBytes = 256 * 1024 * 1024;
  static const maxExpandedBytes = 512 * 1024 * 1024;
  static const maxEntryBytes = 64 * 1024 * 1024;
  static const maxEntries = 20000;
  static const maxRecords = 200000;

  static WorkspaceImportResult decode(List<int> bytes) {
    if (bytes.length > maxInputBytes)
      throw const FormatException('工作区 ZIP 超过 256 MiB 上限');
    final input = Uint8List.fromList(bytes);
    _checkDirectory(input);
    final Archive archive;
    try {
      archive = ZipDecoder().decodeBytes(input, verify: true);
    } catch (_) {
      throw const FormatException('工作区 ZIP 损坏或压缩格式暂未支持');
    }
    final entries = <String, ArchiveFile>{};
    for (final file in archive) {
      _path(file.name);
      if (!file.isFile || file.isSymbolicLink)
        throw const FormatException('ZIP 仅接受普通文件');
      if (entries.containsKey(file.name))
        throw const FormatException('ZIP 存在重复条目');
      entries[file.name] = file;
    }
    Map<String, dynamic> readJson(String path) {
      final file = entries[path];
      if (file == null) throw FormatException('ZIP 缺少 $path');
      return _map(jsonDecode(utf8.decode(file.content as List<int>)), path);
    }

    final manifest = readJson('manifest.json');
    _version(manifest);
    final workspace = _map(manifest['workspace'], 'manifest.workspace');
    final workspaceId = _required(workspace, 'id');
    final tables = <String, List<Map<String, dynamic>>>{};
    final listed = <String>{'manifest.json'};
    var recordCount = 0;
    void check(Map<String, dynamic> entry, String path) {
      _path(path);
      if (!listed.add(path)) throw const FormatException('清单存在重复路径');
      final file = entries[path];
      if (file == null) throw FormatException('ZIP 缺少清单条目 $path');
      if (sha256.convert(file.content as List<int>).toString() !=
          _required(entry, 'sha256').toLowerCase())
        throw FormatException('$path SHA-256 校验失败');
      if (entry.containsKey('size_bytes') && entry['size_bytes'] != file.size)
        throw FormatException('$path 体积与清单不符');
    }

    for (final raw in _list(manifest['tables'], 'manifest.tables')) {
      final entry = _map(raw, 'tables[]');
      final name = _required(entry, 'name');
      final path = _required(entry, 'path');
      if (!RegExp(r'^[a-z][a-z0-9_]*$').hasMatch(name) ||
          tables.containsKey(name) ||
          path != 'data/$name.json')
        throw const FormatException('导出表名称或路径无效');
      check(entry, path);
      final table = readJson(path);
      _version(table);
      if (table['table'] != name) throw const FormatException('导出表名称不符');
      final records = _list(table['records'], 'records');
      if (entry['record_count'] is! int ||
          records.length != entry['record_count'])
        throw const FormatException('导出表记录数不符');
      recordCount += records.length;
      if (recordCount > maxRecords)
        throw const FormatException('导出记录超过 200000 条上限');
      tables[name] = records.map((raw) {
        final row = _map(raw, 'records[]');
        if (row['workspace_id'] != workspaceId)
          throw const FormatException('导出记录工作区不匹配');
        return row;
      }).toList();
    }
    final files = _list(manifest['files'], 'manifest.files');
    for (final raw in files) {
      final entry = _map(raw, 'files[]');
      final path = _required(entry, 'path');
      if (!path.startsWith('uploads/${_required(entry, 'file_id')}/'))
        throw const FormatException('附件路径无效');
      check(entry, path);
    }
    final memoryFiles = <String, ArchiveFile>{};
    for (final raw in _list(manifest['memory'], 'manifest.memory')) {
      final entry = _map(raw, 'memory[]');
      final relative = _required(entry, 'relative_path');
      _path(relative);
      final path = _required(entry, 'path');
      if (path != 'memory/$relative') throw const FormatException('记忆文件路径无效');
      check(entry, path);
      memoryFiles[relative] = entries[path]!;
    }
    if (entries.keys.any((path) => !listed.contains(path)))
      throw const FormatException('ZIP 含有未列入清单的条目');
    return _convert(tables, workspace, memoryFiles, files.length);
  }

  static WorkspaceImportResult _convert(
    Map<String, List<Map<String, dynamic>>> tables,
    Map<String, dynamic> workspace,
    Map<String, ArchiveFile> memoryFiles,
    int attachmentCount,
  ) {
    final warnings = <String>[
      '仅转换核心学习内容；历史修订、消息分支、富组件、权限及服务配置等保留在 imports 源包中。',
    ];
    final fallback =
        DateTime.tryParse(_text(workspace['created_at']))?.toIso8601String() ??
        '1970-01-01T00:00:00.000Z';
    String date(Map<String, dynamic> row, [String key = 'created_at']) =>
        DateTime.tryParse(_text(row[key]))?.toIso8601String() ?? fallback;
    List<Map<String, dynamic>> rows(String name) => tables[name] ?? [];
    final goalsById = {
      for (final row in rows('goals')) _required(row, 'id'): row,
    };
    final graphs = <String, Map<String, dynamic>>{};
    final nodeGraphs = <String, String>{};
    for (final row in rows('graphs')) {
      final id = _required(row, 'id');
      if (graphs.containsKey(id)) throw const FormatException('graphs 存在重复 id');
      graphs[id] = {
        'id': id,
        'title': _text(row['title']),
        'description': _text(
          goalsById[_text(row['goal_id'])]?['desired_outcome'],
        ),
        'createdAt': date(row),
        'nodes': <Map<String, dynamic>>[],
        'edges': <Map<String, dynamic>>[],
      };
    }
    var orphanCount = 0;
    for (final row in rows('graph_nodes')) {
      final graphId = _text(row['graph_id']);
      final graph = graphs[graphId];
      if (graph == null) {
        orphanCount++;
        continue;
      }
      final id = _required(row, 'id');
      if (nodeGraphs.containsKey(id))
        throw const FormatException('graph_nodes 存在重复 id');
      nodeGraphs[id] = graphId;
      final nodes = graph['nodes'] as List;
      final stars = _number(row['mastery_stars']);
      nodes.add({
        'id': id,
        'title': _text(row['label']),
        'summary': _text(row['description']),
        'status': stars >= 3
            ? 'mastered'
            : stars > 0
            ? 'learning'
            : 'todo',
        'x': 120.0 + (nodes.length % 4) * 220,
        'y': 120.0 + (nodes.length ~/ 4) * 160,
        'tags': [_text(row['node_type'])].where((s) => s.isNotEmpty).toList(),
      });
    }
    for (final row in rows('graph_edges')) {
      final graphId = _text(row['graph_id']);
      final from = _text(row['source_node_id']);
      final to = _text(row['target_node_id']);
      if (graphs[graphId] == null ||
          nodeGraphs[from] != graphId ||
          nodeGraphs[to] != graphId) {
        orphanCount++;
        continue;
      }
      (graphs[graphId]!['edges'] as List).add({
        'from': from,
        'to': to,
        'label': _text(row['relation']),
      });
    }
    if (nodeGraphs.isNotEmpty)
      warnings.add(
        'mastery_stars 0/1–2/3及以上映射为待学/在学/已掌握，节点按网格排列；原星级及教学策略保留在源包中。',
      );
    if (orphanCount > 0) warnings.add('跳过 $orphanCount 个图谱或端点缺失的节点/边。');
    final sessions = <String, Map<String, dynamic>>{};
    for (final row in rows('chat_sessions')) {
      final id = _required(row, 'id');
      if (sessions.containsKey(id))
        throw const FormatException('chat_sessions 存在重复 id');
      final capsule = row['context_capsule'];
      final nodeId = capsule is Map ? _text(capsule['current_node_id']) : '';
      final rawGraph = _text(row['graph_id']);
      final graphId = graphs.containsKey(rawGraph)
          ? rawGraph
          : nodeGraphs[nodeId];
      sessions[id] = {
        'id': id,
        'title': _text(row['title']),
        'graphId': graphId,
        'nodeId':
            nodeGraphs.containsKey(nodeId) && nodeGraphs[nodeId] == graphId
            ? nodeId
            : null,
        'updatedAt': date(row, 'updated_at'),
        'messages': <Map<String, dynamic>>[],
      };
    }
    var skippedMessages = 0;
    final messageIds = <String>{};
    for (final row in rows('messages')) {
      final session = sessions[_text(row['session_id'])];
      final role = _text(row['role']);
      if (session == null ||
          !const ['user', 'assistant', 'system'].contains(role)) {
        skippedMessages++;
        continue;
      }
      final id = _required(row, 'id');
      if (!messageIds.add(id)) throw const FormatException('messages 存在重复 id');
      var content = _text(row['content']);
      if (content.isEmpty && row['parts'] is List)
        content = (row['parts'] as List)
            .whereType<Map>()
            .where((p) => p['type'] == 'text')
            .map((p) => _text(p['content']))
            .where((s) => s.isNotEmpty)
            .join('\n\n');
      final trace = row['provider_trace'];
      (session['messages'] as List).add({
        'id': id,
        'role': role,
        'content': content,
        'createdAt': date(row),
        'model': trace is Map ? _text(trace['model']) : '',
        'error': row['status'] == 'failed',
      });
    }
    for (final session in sessions.values) {
      (session['messages'] as List<Map<String, dynamic>>).sort(
        (a, b) =>
            DateTime.parse(a['createdAt'] as String)
                .compareTo(DateTime.parse(b['createdAt'] as String)),
      );
    }
    if (skippedMessages > 0)
      warnings.add('跳过 $skippedMessages 条会话缺失或角色未支持的消息。');
    final exercises = <Map<String, dynamic>>[];
    final exerciseIds = <String>{};
    var skippedExercises = 0;
    for (final row in rows('exercises')) {
      final type = _text(row['question_type']);
      if (!const ['single_choice', 'short_answer'].contains(type)) {
        skippedExercises++;
        continue;
      }
      final id = _required(row, 'id');
      final options = row['options'] is List
          ? (row['options'] as List).map(_text).toList()
          : <String>[];
      var answer = _text(row['answer_key']);
      if (type == 'single_choice' &&
          !options.contains(answer) &&
          RegExp(r'^[A-Za-z]$').hasMatch(answer.trim())) {
        final index = answer.trim().toUpperCase().codeUnitAt(0) - 65;
        if (index >= 0 && index < options.length) {
          answer = options[index];
          warnings.add('练习 $id 的字母答案已按选项顺序转换为选项原文。');
        }
      }
      if (type == 'single_choice' &&
          (options.isEmpty ||
              options.any((s) => s.trim().isEmpty) ||
              !options.contains(answer))) {
        skippedExercises++;
        continue;
      }
      if (!exerciseIds.add(id))
        throw const FormatException('exercises 存在重复 id');
      final nodeId = _text(row['node_id']);
      exercises.add({
        'id': id,
        'question': _text(row['prompt']),
        'kind': type == 'single_choice' ? 'singleChoice' : 'shortAnswer',
        'options': options,
        'answer': answer,
        'explanation': _text(row['explanation']),
        'nodeId': nodeGraphs.containsKey(nodeId) ? nodeId : null,
        'graphId': nodeGraphs[nodeId],
      });
    }
    if (skippedExercises > 0)
      warnings.add('跳过 $skippedExercises 道未支持题型；目前转换单选题与简答题。');
    final attempts = <Map<String, dynamic>>[];
    final exerciseOptions = {
      for (final exercise in exercises)
        if (exercise['kind'] == 'singleChoice')
          exercise['id'] as String: exercise['options'] as List<String>,
    };
    for (final row in rows('answer_records')) {
      final exerciseId = _text(row['exercise_id']);
      if (!exerciseIds.contains(exerciseId)) continue;
      if (row['is_correct'] is! bool)
        throw const FormatException('answer_records.is_correct 必须为布尔值');
      var response = _text(row['answer']);
      final options = exerciseOptions[exerciseId];
      if (options != null &&
          !options.contains(response) &&
          RegExp(r'^[A-Za-z]$').hasMatch(response.trim())) {
        final index = response.trim().toUpperCase().codeUnitAt(0) - 65;
        if (index >= 0 && index < options.length) response = options[index];
      }
      attempts.add({
        'id': _required(row, 'id'),
        'exerciseId': exerciseId,
        'response': response,
        'correct': row['is_correct'],
        'createdAt': date(row),
      });
    }
    final chunks = <String, List<Map<String, dynamic>>>{};
    for (final row in rows('file_text_chunks')) {
      (chunks[_text(row['file_id'])] ??= []).add(row);
    }
    final resources = <Map<String, dynamic>>[];
    for (final row in rows('files')) {
      final id = _required(row, 'id');
      final textChunks = chunks[id] ?? [];
      textChunks.sort(
        (a, b) => _number(a['ordinal']).compareTo(_number(b['ordinal'])),
      );
      resources.add({
        'id': id,
        'title': _text(row['original_name']),
        'fileName': _text(row['original_name']),
        'content': textChunks.map((r) => _text(r['content'])).join('\n\n'),
        'summary': '',
        'tags': <String>[],
        'createdAt': date(row),
      });
    }
    if (attachmentCount > 0 || resources.isNotEmpty)
      warnings.add(
        '原附件保存在 imports 源包中，桌面仅文本资源（file_text_chunks）；未重新解析 PDF、Office 或二进制附件。',
      );
    final memories = <Map<String, dynamic>>[];
    var missingMemory = 0;
    for (final row in rows('memory_records')) {
      if (row['deleted_at'] != null ||
          row['content_destroyed_at'] != null ||
          const ['deleted', 'forgotten', 'tombstoned'].contains(row['state']))
        continue;
      final file = memoryFiles[_text(row['relative_path'])];
      var content = '';
      if (file != null) {
        try {
          content = utf8.decode(file.content as List<int>);
        } on FormatException {
          warnings.add('记忆 ${_required(row, 'id')} 的文件不是 UTF-8 文本，仅保留元数据。');
        }
      }
      if (content.isEmpty) {
        final payload = row['structured_payload'];
        if (payload is Map) content = _text(payload['content']);
        if (content.isEmpty) {
          content = _text(row['title']);
          missingMemory++;
        }
      }
      memories.add({
        'id': _required(row, 'id'),
        'content': content,
        'source': _text(row['source']),
        'tags': [
          _text(row['zone']),
          _text(row['record_kind']),
        ].where((s) => s.isNotEmpty).toList(),
        'createdAt': date(row),
      });
    }
    if (missingMemory > 0)
      warnings.add('$missingMemory 条记忆缺少正文文件，桌面仅保留原始标题，完整元数据保存在源包中。');
    final reflections = <Map<String, dynamic>>[];
    for (final row in rows('reflection_reports')) {
      final sections = <String>[
        _text(row['summary']),
        _text(row['roast_text']),
        _text(row['reflection_text']),
        _text(row['letter_text']),
        _text(row['manual_notes_text']),
      ].where((s) => s.isNotEmpty).toList();
      reflections.add({
        'id': _required(row, 'id'),
        'title': _text(row['headline']).isEmpty
            ? '${_text(row['period_key'])} 反思'.trim()
            : _text(row['headline']),
        'content': sections.join('\n\n'),
        'linkedNodeId': null,
        'createdAt': date(row),
      });
    }
    final goals = <Map<String, dynamic>>[];
    for (final row in rows('goals')) {
      final sections = <String>[
        _text(row['raw_prompt']),
        if (_text(row['intent']).isNotEmpty) '学习意图：${_text(row['intent'])}',
        if (_text(row['desired_outcome']).isNotEmpty)
          '期望结果：${_text(row['desired_outcome'])}',
        if (_text(row['time_limit']).isNotEmpty)
          '时间约束：${_text(row['time_limit'])}',
      ].where((s) => s.isNotEmpty).toList();
      goals.add({
        'id': _required(row, 'id'),
        'title': _text(row['title']),
        'detail': sections.join('\n\n'),
        'targetMinutes': 0,
        'doneMinutes': 0,
        'dueDate': DateTime.tryParse(_text(row['deadline_at']))
            ?.toIso8601String(),
        'createdAt': date(row),
      });
    }
    if (goals.isNotEmpty)
      warnings.add('上游目标没有等价的累计分钟字段，目标/已学分钟设为 0；时间约束保留为文字，截止时间取 deadline_at。');
    const mapped = {
      'graphs',
      'graph_nodes',
      'graph_edges',
      'chat_sessions',
      'messages',
      'exercises',
      'answer_records',
      'files',
      'file_text_chunks',
      'memory_records',
      'reflection_reports',
      'goals',
    };
    final unmapped = tables.entries
        .where((e) => !mapped.contains(e.key) && e.value.isNotEmpty)
        .toList();
    if (unmapped.isNotEmpty)
      warnings.add(
        '未映射的非空表保留在 imports 源包中：${unmapped.map((e) => '${e.key} (${e.value.length})').join('、')}。',
      );
    return WorkspaceImportResult(
      data: {
        'version': 1,
        'graphs': graphs.values.toList(),
        'sessions': sessions.values.toList(),
        'exercises': exercises,
        'attempts': attempts,
        'resources': resources,
        'memories': memories,
        'reflections': reflections,
        'goals': goals,
        'slots': <Map<String, dynamic>>[],
      },
      warnings: warnings,
    );
  }

  static String _text(Object? value) => value is String ? value : '';
  static num _number(Object? value) => value is num ? value : 0;
  static String _required(Map<String, dynamic> map, String key) {
    final value = map[key];
    if (value is! String || value.trim().isEmpty)
      throw FormatException('$key 必须为非空字符串');
    return value;
  }

  static Map<String, dynamic> _map(Object? value, String path) {
    if (value is! Map<String, dynamic>) throw FormatException('$path 必须为对象');
    return value;
  }

  static List<dynamic> _list(Object? value, String path) {
    if (value is! List) throw FormatException('$path 必须为列表');
    return value;
  }

  static void _version(Map<String, dynamic> value) {
    if (value['format'] != format || value['schema_version'] != schemaVersion)
      throw const FormatException('不是支持的 learngraph.workspace-export 1.0 导出');
  }

  static void _path(String path) {
    if (path.isEmpty ||
        path.length > 1024 ||
        path.startsWith('/') ||
        path.contains('\\') ||
        path.contains(':') ||
        path.codeUnits.any((c) => c < 32) ||
        path.split('/').any((p) => p.isEmpty || p == '.' || p == '..'))
      throw FormatException('ZIP 路径无效：$path');
  }

  // 先检查目录再交给 archive 解压，限制条目数和声明展开体积。
  static void _checkDirectory(Uint8List bytes) {
    if (bytes.length < 22) throw const FormatException('输入不是完整 ZIP');
    final view = ByteData.sublistView(bytes);
    int u16(int i) => view.getUint16(i, Endian.little);
    int u32(int i) => view.getUint32(i, Endian.little);
    var end = -1;
    final start = bytes.length > 65557 ? bytes.length - 65557 : 0;
    for (var i = bytes.length - 22; i >= start; i--) {
      if (u32(i) == 0x06054b50 && i + 22 + u16(i + 20) == bytes.length) {
        end = i;
        break;
      }
    }
    if (end < 0) throw const FormatException('ZIP 中心目录缺失');
    if (u16(end + 4) != 0 || u16(end + 6) != 0 || u16(end + 8) != u16(end + 10))
      throw const FormatException('分卷 ZIP 暂未支持');
    final count = u16(end + 10), size = u32(end + 12), offset = u32(end + 16);
    if (count == 0xffff || size == 0xffffffff || offset == 0xffffffff)
      throw const FormatException('ZIP64 暂未支持，请分批导出');
    if (count > maxEntries) throw const FormatException('ZIP 超过 20000 条目上限');
    if (offset + size != end) throw const FormatException('ZIP 中心目录范围无效');
    var cursor = offset, expanded = 0;
    final paths = <String>{};
    for (var i = 0; i < count; i++) {
      if (cursor + 46 > end || u32(cursor) != 0x02014b50)
        throw const FormatException('ZIP 条目头损坏');
      final flags = u16(cursor + 8),
          method = u16(cursor + 10),
          packed = u32(cursor + 20),
          unpacked = u32(cursor + 24),
          nameLength = u16(cursor + 28);
      final next =
              cursor + 46 + nameLength + u16(cursor + 30) + u16(cursor + 32),
          local = u32(cursor + 42);
      if (next > end ||
          (flags & 1) != 0 ||
          !const [0, 8].contains(method) ||
          packed == 0xffffffff ||
          unpacked == 0xffffffff ||
          local == 0xffffffff)
        throw const FormatException('ZIP 条目损坏、加密或压缩方式暂未支持');
      final name = utf8.decode(
        bytes.sublist(cursor + 46, cursor + 46 + nameLength),
      );
      _path(name);
      if (!paths.add(name)) throw const FormatException('ZIP 存在重复条目');
      if (unpacked > maxEntryBytes)
        throw const FormatException('ZIP 条目超过 64 MiB 上限');
      expanded += unpacked;
      if (expanded > maxExpandedBytes)
        throw const FormatException('ZIP 展开体积超过 512 MiB 上限');
      if (local + 30 > offset || u32(local) != 0x04034b50)
        throw const FormatException('ZIP 本地文件头无效');
      final localNameLength = u16(local + 26),
          payload = local + 30 + u16(local + 26) + u16(local + 28);
      if (payload + packed > offset ||
          localNameLength != nameLength ||
          u16(local + 6) != flags ||
          u16(local + 8) != method ||
          utf8.decode(
                bytes.sublist(local + 30, local + 30 + localNameLength),
              ) !=
              name)
        throw const FormatException('ZIP 本地文件头与中心目录不符');
      cursor = next;
    }
    if (cursor != end) throw const FormatException('ZIP 条目数量与中心目录不符');
  }
}
