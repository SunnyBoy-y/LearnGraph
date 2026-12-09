import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;

import 'backup_service.dart';

import 'ai_client.dart';
import 'app_paths.dart';
import 'local_store.dart';
import 'models.dart';
import 'settings.dart';

/// 应用级状态：持有配置、仓库、AI 客户端与当前导航位置。
///
/// 所有页面通过 [AppState.of] 取得同一实例；写入后调用 [notify] 触发刷新。
class AppState extends ChangeNotifier {
  AppState({required this.paths, required this.store, required this.settings}) {
    // 首次运行即生成便携文件，之后仅通过显式操作写入。
    if (!paths.settingsFile.existsSync()) SettingsStore(paths).save(settings);
    if (!paths.databaseFile.existsSync()) store.save();
  }

  final AppPaths paths;
  final LocalStore store;
  AppSettings settings;

  late final SettingsStore _settingsStore = SettingsStore(paths);
  late final AiClient ai = AiClient(settings);

  /// 当前选中页面索引，与导航栏顺序一致。
  int pageIndex = 0;

  /// 恢复或清空数据后重建页面，避免继续引用被替换的模型对象。
  int dataRevision = 0;

  /// 当前打开的图谱与对话，跨页共享。
  String? activeGraphId;
  String? activeSessionId;

  String? startupNotice;

  void notify() => notifyListeners();

  void setPage(int index) {
    if (pageIndex == index) return;
    pageIndex = index;
    notify();
  }

  void updateSettings(AppSettings next) {
    _settingsStore.save(next);
    settings = next;
    ai.settings = next;
    notify();
  }

  @override
  void dispose() {
    ai.dispose();
    super.dispose();
  }

  File exportBackup() => BackupService.export(paths, store, settings);

  Future<List<String>> restoreBackup(File source) async {
    // 所有内容先解析和验证，再备份现有资料，避免无效导入破坏当前库。
    final contents = BackupService.read(source);
    LocalStore.validateJson(contents.data);
    final previousData = store.toJson();
    final previousSettings = settings;
    final previousBackup = exportBackup();
    final stamp = DateTime.now().microsecondsSinceEpoch;
    final staging = paths.dir('cache/restore-$stamp');
    final oldAttachments = Directory(
      p.join(paths.cacheDir.path, 'attachments-before-$stamp'),
    );
    final target = paths.attachmentsDir;
    var movedOld = false;
    var installedNew = false;
    try {
      for (final entry in contents.attachments.entries) {
        File(p.join(staging.path, entry.key))
            .writeAsBytesSync(entry.value, flush: true);
      }
      // 保留原始上游包，未映射字段可随时从中取回。
      final imported = paths.dir('imports');
      source.copySync(
        p.join(imported.path, '$stamp-${p.basename(source.path)}'),
      );
      target.renameSync(oldAttachments.path);
      movedOld = true;
      staging.renameSync(target.path);
      installedNew = true;
      final restoredSettings = contents.settings;
      final nextSettings =
          restoredSettings?.copyWith(
            apiKey: restoredSettings.baseUrl == settings.baseUrl
                ? settings.apiKey
                : '',
          ) ??
          settings;
      _settingsStore.save(nextSettings);
      store.replaceFromJson(contents.data);
      settings = nextSettings;
      ai.settings = nextSettings;
    } catch (_) {
      _settingsStore.save(previousSettings);
      store.replaceFromJson(previousData);
      if (installedNew && target.existsSync())
        target.deleteSync(recursive: true);
      if (movedOld && oldAttachments.existsSync())
        oldAttachments.renameSync(target.path);
      rethrow;
    } finally {
      if (staging.existsSync()) staging.deleteSync(recursive: true);
    }
    activeGraphId = null;
    activeSessionId = null;
    ai.cancel();
    dataRevision++;
    notify();
    return [...contents.warnings, '恢复前自动备份：${previousBackup.path}'];
  }

  ThemeMode get themeMode => switch (settings.themeMode) {
    'light' => ThemeMode.light,
    'dark' => ThemeMode.dark,
    _ => ThemeMode.system,
  };

  // ---------- 图谱 ----------

  KnowledgeGraph? get activeGraph => store.graphById(activeGraphId);

  KnowledgeGraph ensureGraph() {
    final existing = activeGraph;
    if (existing != null) return existing;
    if (store.graphs.isNotEmpty) {
      activeGraphId = store.graphs.first.id;
      return store.graphs.first;
    }
    final created = store.createGraph(
      '我的第一个图谱',
      description: '从一个目标出发，逐步补齐知识点。',
    );
    _seedStarterGraph(created);
    activeGraphId = created.id;
    return created;
  }

  /// 首次运行写入一个可立即操作的最小图谱，避免空白页。
  void _seedStarterGraph(KnowledgeGraph graph) {
    final root = store.addNode(
      graph,
      '学习目标',
      summary: '拖动节点调整布局，双击节点开始对话，在右侧切换掌握程度。',
    );
    final a = store.addNode(graph, '核心概念', summary: '把大目标拆成可验证的小知识点。');
    final b = store.addNode(graph, '动手练习', summary: '每个知识点都配一道练习题。');
    store.linkNodes(graph, root.id, a.id, label: '拆解');
    store.linkNodes(graph, a.id, b.id, label: '验证');
  }

  GraphNode? nodeById(String? graphId, String? nodeId) {
    final graph = store.graphById(graphId);
    if (graph == null || nodeId == null) return null;
    for (final n in graph.nodes) {
      if (n.id == nodeId) return n;
    }
    return null;
  }

  // ---------- 对话 ----------

  ChatSession? get activeSession => store.sessionById(activeSessionId);

  ChatSession startSession({
    String? graphId,
    String? nodeId,
    String title = '新对话',
  }) {
    final session = store.createSession(
      graphId: graphId,
      nodeId: nodeId,
      title: title,
    );
    activeSessionId = session.id;
    notify();
    return session;
  }

  /// 组装发给模型的上下文：系统角色 + 关联节点信息 + 命中记忆 + 最近若干轮。
  List<ChatTurn> buildContext(ChatSession session, String latestUserText) {
    final turns = <ChatTurn>[];
    final node = nodeById(session.graphId, session.nodeId);
    final graph = store.graphById(session.graphId);
    final buffer = StringBuffer()
      ..writeln('你是 LearnGraph 桌面版的学习助手，用简体中文回答。')
      ..writeln('回答要具体、可执行，优先给出步骤与例子，不空谈。');
    if (graph != null) {
      buffer.writeln(
        '当前学习图谱：${graph.title}（共 ${graph.nodes.length} 个知识点，已掌握 ${graph.masteredCount} 个）。',
      );
    }
    if (node != null) {
      buffer.writeln(
        '当前聚焦知识点：${node.title}；状态：${node.status.label}；备注：${node.summary}',
      );
    }
    final memories = store.searchMemories(latestUserText);
    if (memories.isNotEmpty) {
      buffer.writeln('与该问题相关的历史记忆：');
      for (final m in memories) {
        buffer.writeln('- ${m.content}');
      }
    }
    turns.add(ChatTurn('system', buffer.toString()));

    final history = session.messages.where((m) => !m.error).toList();
    final recent = history.length > 12
        ? history.sublist(history.length - 12)
        : history;
    for (final m in recent) {
      if (m.content.trim().isEmpty) continue;
      turns.add(ChatTurn(m.role.name, m.content));
    }
    return turns;
  }
}
