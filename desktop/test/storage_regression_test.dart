import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/core/app_paths.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/models.dart';
import 'package:learngraph_desktop/core/settings.dart';

void main() {
  late Directory root;
  late AppPaths paths;

  setUp(() {
    final parent = Directory('build/storage_regression')
      ..createSync(recursive: true);
    root = parent.createTempSync('case_');
    paths = AppPaths.initialize(dataDirOverride: root);
  });

  tearDown(() {
    if (root.existsSync()) root.deleteSync(recursive: true);
  });

  List<File> corruptFiles(String name) => root
      .listSync()
      .whereType<File>()
      .where((file) => file.path.contains('$name.corrupt-'))
      .toList();

  test('损坏和空白主文件先保留精确内容，重建后副本仍在', () {
    for (final text in ['{ broken', '   ', '{"graphs":"bad"}']) {
      paths.databaseFile.writeAsStringSync(text);
      final store = LocalStore(paths)..load();
      expect(store.isLoaded, isTrue);
      expect(store.lastRecoveryNotice, isNotNull);
      expect(
        corruptFiles('learngraph.json')
            .any((f) => f.readAsStringSync() == text),
        isTrue,
      );
      store.createGraph('重建');
      expect(
        corruptFiles('learngraph.json')
            .any((f) => f.readAsStringSync() == text),
        isTrue,
      );
    }
  });

  test('读取失败抛出异常并阻止空库覆盖', () {
    if (paths.databaseFile.existsSync()) paths.databaseFile.deleteSync();
    Directory(paths.databaseFile.path).createSync();
    final store = LocalStore(paths);
    expect(store.load, throwsA(isA<FileSystemException>()));
    expect(store.isLoaded, isFalse);
    expect(store.save, throwsStateError);
    expect(Directory(paths.databaseFile.path).existsSync(), isTrue);
  });

  test('导入后部字段异常不改变已有对象或主文件', () {
    final store = LocalStore(paths)..load();
    final original = store.createGraph('保留图谱');
    final before = paths.databaseFile.readAsStringSync();
    final invalid = store.toJson();
    invalid['graphs'] = [KnowledgeGraph(id: 'new', title: '新图谱').toJson()];
    invalid['slots'] = [
      {'id': 'bad', 'weekday': 'Monday'},
    ];
    expect(() => store.replaceFromJson(invalid), throwsFormatException);
    expect(identical(store.graphs.single, original), isTrue);
    expect(paths.databaseFile.readAsStringSync(), before);
  });

  test('导入写盘失败保持内存和主文件，且清理临时文件', () {
    final store = LocalStore(paths)..load();
    final graph = store.createGraph('保留');
    final before = paths.databaseFile.readAsStringSync();
    Directory('${paths.databaseFile.path}.tmp').createSync();
    expect(
      () => store.replaceFromJson({'version': 1, 'graphs': []}),
      throwsA(isA<FileSystemException>()),
    );
    expect(identical(store.graphs.single, graph), isTrue);
    expect(paths.databaseFile.readAsStringSync(), before);
  });

  test('合法早期数据缺省version按1恢复，内存及磁盘同时更新', () {
    final store = LocalStore(paths)..load();
    store.createGraph('旧图谱');
    final graph = KnowledgeGraph(
      id: 'imported',
      title: '恢复图谱',
      nodes: const [],
    );
    store.replaceFromJson({
      'graphs': [graph.toJson()],
    });
    expect(store.graphs.single.id, 'imported');
    expect(
      (jsonDecode(paths.databaseFile.readAsStringSync()) as Map)['version'],
      1,
    );
    expect((LocalStore(paths)..load()).graphs.single.id, 'imported');
  });

  test('格式验证检查列表、子元素、重复id、枚举、日期和数值', () {
    final cases = <Map<String, dynamic>>[
      {'version': 2},
      {'version': null},
      {'unrelated': true},
      {'graphs': null},
      {
        'graphs': [42],
      },
      {
        'graphs': [
          {'id': 12},
        ],
      },
      {
        'graphs': [
          {'id': 'g'},
          {'id': 'g'},
        ],
      },
      {
        'graphs': [
          {
            'id': 'g',
            'nodes': [false],
          },
        ],
      },
      {
        'graphs': [
          {
            'id': 'g',
            'nodes': [
              {'id': 'n', 'status': 'oops'},
            ],
          },
        ],
      },
      {
        'sessions': [
          {
            'id': 's',
            'messages': [
              {'id': 'm', 'role': 'oops'},
            ],
          },
        ],
      },
      {
        'sessions': [
          {'id': 's', 'updatedAt': 'not-date'},
        ],
      },
      {
        'resources': [
          {
            'id': 'r',
            'tags': [42],
          },
        ],
      },
      {
        'goals': [
          {'id': 'g', 'doneMinutes': -1},
        ],
      },
      {
        'slots': [
          {'id': 's', 'weekday': 8},
        ],
      },
      {
        'slots': [
          {'id': 's', 'minuteOfDay': 1440},
        ],
      },
      {
        'exercises': [
          {
            'id': 'e',
            'options': ['A'],
            'answer': 'B',
          },
        ],
      },
      {
        'exercises': [
          {
            'id': 'e',
            'options': [5],
          },
        ],
      },
    ];
    for (final value in cases) {
      expect(
        () => LocalStore.validateJson(value),
        throwsFormatException,
        reason: '$value',
      );
    }
  });

  test('模型接受const列表并拷贝外部集合及导出的列表', () {
    final tags = <String>['原始'];
    final memory = MemoryEntry(id: 'm', content: 'c', tags: tags);
    tags.add('外部');
    expect(memory.tags, ['原始']);
    (memory.toJson()['tags'] as List).add('导出');
    expect(memory.tags, ['原始']);
    final node = GraphNode(id: 'n', title: 'N', tags: const []);
    final graph = KnowledgeGraph(
      id: 'g',
      title: 'G',
      nodes: const [],
      edges: const [],
    );
    final session = ChatSession(id: 's', title: 'S', messages: const []);
    final exercise = Exercise(id: 'e', question: 'Q', options: const []);
    final resource = LearningResource(id: 'r', title: 'R', tags: const []);
    node.tags.add('新');
    graph.nodes.add(node);
    graph.edges.add(GraphEdge(from: 'n', to: 'b'));
    session.messages.add(
      ChatMessage(id: 'msg', role: MessageRole.user, content: 'Hi'),
    );
    exercise.options.add('A');
    resource.tags.add('资料');
    expect(graph.nodes.single, node);
    expect(session.messages, hasLength(1));
    expect(exercise.options, ['A']);
    expect(resource.tags, ['资料']);
  });

  test('快速连续生成id仍唯一', () {
    final ids = List.generate(10000, (_) => newEntityId('n'));
    expect(ids.toSet(), hasLength(ids.length));
  });

  test('损坏设置先保留副本，保存默认配置后原文仍可恢复', () {
    const bad = '{"requestTimeoutSeconds":"oops"}';
    paths.settingsFile.writeAsStringSync(bad);
    final settingsStore = SettingsStore(paths);
    expect(settingsStore.load().model, const AppSettings().model);
    expect(corruptFiles('settings.json').single.readAsStringSync(), bad);
    settingsStore.save(const AppSettings());
    expect(corruptFiles('settings.json').single.readAsStringSync(), bad);
  });

  test('未load的SettingsStore保存也先保护损坏文件', () {
    paths.settingsFile.writeAsStringSync('broken');
    SettingsStore(paths).save(const AppSettings(model: 'new-model'));
    expect(corruptFiles('settings.json').single.readAsStringSync(), 'broken');
    expect(SettingsStore(paths).load().model, 'new-model');
  });

  test('设置读取失败直接抛出且原路径保持', () {
    if (paths.settingsFile.existsSync()) paths.settingsFile.deleteSync();
    Directory(paths.settingsFile.path).createSync();
    expect(SettingsStore(paths).load, throwsA(isA<FileSystemException>()));
    expect(Directory(paths.settingsFile.path).existsSync(), isTrue);
  });

  test('严格设置验证类型范围，decode兼容默认回退', () {
    for (final json in <Map<String, dynamic>>[
      {'apiKey': 5},
      {'themeMode': 'weird'},
      {'streamResponses': 'yes'},
      {'requestTimeoutSeconds': 0},
      {'requestTimeoutSeconds': 1.5},
      {'dailyGoalMinutes': -1},
      {'baseUrl': 'file:///tmp'},
      {'baseUrl': 'https://example.com/v1?q=x'},
      {'model': null},
    ]) {
      expect(
        () => AppSettings.fromJson(json),
        throwsFormatException,
        reason: '$json',
      );
      expect(
        AppSettings.decode(jsonEncode(json)).model,
        const AppSettings().model,
      );
    }
    expect(const AppSettings(baseUrl: 'not-a-url').hasModelConfig, isFalse);
    expect(
      const AppSettings(baseUrl: 'ftp://localhost').hasModelConfig,
      isFalse,
    );
    expect(AppSettings.fromJson({'dailyGoalMinutes': 0}).dailyGoalMinutes, 0);
  });
}
