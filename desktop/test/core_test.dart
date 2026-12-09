import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/core/app_paths.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/models.dart';
import 'package:learngraph_desktop/core/settings.dart';

void main() {
  late Directory tempDir;
  late AppPaths paths;

  setUp(() {
    tempDir = Directory.systemTemp.createTempSync('learngraph_test_');
    paths = AppPaths.initialize(dataDirOverride: tempDir);
  });

  tearDown(() {
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  group('AppPaths', () {
    test('数据目录被创建在指定根目录下', () {
      expect(paths.root.existsSync(), isTrue);
      expect(paths.databaseFile.path, endsWith('learngraph.json'));
      expect(paths.settingsFile.path, endsWith('settings.json'));
    });

    test('子目录按需创建', () {
      final dir = paths.attachmentsDir;
      expect(dir.existsSync(), isTrue);
    });
  });

  group('AppSettings', () {
    test('默认配置指向本地 OpenAI 兼容端口', () {
      const s = AppSettings();
      expect(s.baseUrl, contains('127.0.0.1'));
      expect(s.isLocalEndpoint, isTrue);
      expect(s.hasModelConfig, isTrue);
    });

    test('空地址不算已配置', () {
      const s = AppSettings(baseUrl: '  ', model: '');
      expect(s.hasModelConfig, isFalse);
    });

    test('远程地址不被识别为本地', () {
      const s = AppSettings(baseUrl: 'https://api.example.com/v1');
      expect(s.isLocalEndpoint, isFalse);
    });

    test('JSON 往返保持字段', () {
      const original = AppSettings(
        baseUrl: 'http://localhost:8080/v1',
        apiKey: 'sk-test',
        model: 'qwen',
        themeMode: 'dark',
        dailyGoalMinutes: 45,
        displayName: '阿吉',
      );
      final restored = AppSettings.decode(original.encode());
      expect(restored.baseUrl, original.baseUrl);
      expect(restored.apiKey, original.apiKey);
      expect(restored.model, original.model);
      expect(restored.themeMode, original.themeMode);
      expect(restored.displayName, original.displayName);
    });

    test('损坏的配置回退默认值', () {
      final restored = AppSettings.decode('{ not json');
      expect(restored.model, const AppSettings().model);
    });

    test('SettingsStore 原子写入并可读回', () {
      final store = SettingsStore(paths);
      expect(store.load().model, const AppSettings().model);
      store.save(const AppSettings(model: 'my-model', themeMode: 'light'));
      final loaded = store.load();
      expect(loaded.model, 'my-model');
      expect(loaded.themeMode, 'light');
      expect(File('${paths.settingsFile.path}.tmp').existsSync(), isFalse);
    });
  });

  group('LocalStore 持久化', () {
    test('新建图谱与节点后写盘并可重载', () {
      final store = LocalStore(paths)..load();
      final graph = store.createGraph('测试图谱');
      final node = store.addNode(graph, '知识点一');
      store.linkNodes(graph, node.id, node.id);
      expect(graph.nodes, hasLength(1));

      final reloaded = LocalStore(paths)..load();
      expect(reloaded.graphs, hasLength(1));
      expect(reloaded.graphs.first.title, '测试图谱');
      expect(reloaded.graphs.first.nodes.first.title, '知识点一');
    });

    test('自连线被忽略', () {
      final store = LocalStore(paths)..load();
      final graph = store.createGraph('G');
      final node = store.addNode(graph, 'A');
      store.linkNodes(graph, node.id, node.id);
      expect(graph.edges, isEmpty);
    });

    test('节点状态按 待学→在学→已掌握 循环', () {
      final store = LocalStore(paths)..load();
      final graph = store.createGraph('G');
      final node = store.addNode(graph, 'A');
      expect(node.status, NodeStatus.todo);
      store.cycleNodeStatus(graph, node.id);
      expect(node.status, NodeStatus.learning);
      store.cycleNodeStatus(graph, node.id);
      expect(node.status, NodeStatus.mastered);
      store.cycleNodeStatus(graph, node.id);
      expect(node.status, NodeStatus.todo);
    });

    test('消息写入后会话标题自动生成', () {
      final store = LocalStore(paths)..load();
      final session = store.createSession();
      store.appendMessage(
        session,
        ChatMessage(id: 'm1', role: MessageRole.user, content: '什么是零空间？'),
      );
      expect(session.title, '什么是零空间？');
      expect(session.messages, hasLength(1));
    });

    test('长标题被截断并加省略号', () {
      final store = LocalStore(paths)..load();
      final session = store.createSession();
      store.appendMessage(
        session,
        ChatMessage(id: 'm1', role: MessageRole.user, content: '一' * 40),
      );
      expect(session.title.endsWith('…'), isTrue);
      expect(session.title.length, lessThanOrEqualTo(25));
    });

    test('记忆检索按关键词与标签排序', () {
      final store = LocalStore(paths)..load();
      store.addMemory('线性代数的秩与零空间容易混淆', tags: ['线性代数']);
      store.addMemory('今天天气不错', tags: ['生活']);
      final hits = store.searchMemories('线性代数');
      expect(hits, hasLength(1));
      expect(hits.first.content, contains('秩与零空间'));
    });

    test('空查询返回空列表', () {
      final store = LocalStore(paths)..load();
      store.addMemory('任意内容');
      expect(store.searchMemories('   '), isEmpty);
    });

    test('练习正确率统计正确', () {
      final store = LocalStore(paths)..load();
      store.recordAttempt(ExerciseAttempt(id: 'a1', exerciseId: 'e1', response: 'A', correct: true));
      store.recordAttempt(ExerciseAttempt(id: 'a2', exerciseId: 'e2', response: 'B', correct: false));
      expect(store.attempts, hasLength(2));
      expect(store.correctAttempts, 1);
      expect(store.accuracy, 0.5);
    });

    test('删除图谱会解除对话关联', () {
      final store = LocalStore(paths)..load();
      final graph = store.createGraph('G');
      final session = store.createSession(graphId: graph.id);
      store.deleteGraph(graph.id);
      expect(store.graphs, isEmpty);
      expect(store.sessions.first.graphId, isNull);
      expect(session.graphId, isNull);
    });

    test('损坏的数据文件被备份并重建空库', () {
      paths.databaseFile.writeAsStringSync('{ broken json');
      final store = LocalStore(paths)..load();
      expect(store.graphs, isEmpty);
      expect(store.lastRecoveryNotice, isNotNull);
      final backups = tempDir
          .listSync()
          .whereType<File>()
          .where((f) => f.path.contains('.corrupt-'))
          .toList();
      expect(backups, isNotEmpty);
    });

    test('统计项在空库时返回零值', () {
      final store = LocalStore(paths)..load();
      expect(store.totalNodes, 0);
      expect(store.masteredNodes, 0);
      expect(store.todaySessionCount, 0);
      expect(store.streakDays, 0);
      expect(store.accuracy, 0);
    });

    test('目标进度按完成分钟累计', () {
      final store = LocalStore(paths)..load();
      final goal = store.addGoal('掌握秩', targetMinutes: 60);
      store.addStudyMinutes(30);
      expect(goal.doneMinutes, 30);
      expect(goal.ratio, closeTo(0.5, 0.001));
      expect(goal.completed, isFalse);
      store.addStudyMinutes(30);
      expect(goal.completed, isTrue);
    });

    test('序列化结果可被 JSON 解析', () {
      final store = LocalStore(paths)..load();
      final graph = store.createGraph('序列化');
      store.addNode(graph, '节点');
      final text = const JsonEncoder().convert(store.toJson());
      final decoded = jsonDecode(text);
      expect(decoded, isA<Map<String, dynamic>>());
      expect((decoded as Map)['version'], 1);
    });
  });
}
