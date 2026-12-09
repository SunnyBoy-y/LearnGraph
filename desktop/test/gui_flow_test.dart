import 'dart:async';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:learngraph_desktop/core/ai_client.dart';
import 'package:learngraph_desktop/core/app_paths.dart';
import 'package:learngraph_desktop/core/app_state.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/models.dart';
import 'package:learngraph_desktop/core/settings.dart';
import 'package:learngraph_desktop/ui/shell.dart';

// 仅替换网络边界；页面、AppState 与磁盘仓库均使用生产实现。
class _ControlledAi extends AiClient {
  _ControlledAi(super.settings);

  final requests = <_Request>[];

  @override
  Future<String> streamChat({
    required List<ChatTurn> messages,
    required void Function(String delta) onDelta,
    void Function(String reasoning)? onReasoning,
  }) {
    final request = _Request(onDelta);
    requests.add(request);
    return request.result.future;
  }
}

class _Request {
  _Request(this.onDelta);

  final void Function(String) onDelta;
  final result = Completer<String>();

  void finish(String text) {
    onDelta(text);
    result.complete(text);
  }
}

class _GuiState extends AppState {
  _GuiState({
    required super.paths,
    required super.store,
    required super.settings,
    required this.ai,
  });

  @override
  final _ControlledAi ai;
}

Finder _field(String label) => find.byWidgetPredicate(
  (widget) => widget is TextField && widget.decoration?.labelText == label,
);

Future<void> _fill(WidgetTester tester, String label, String value) async {
  final field = _field(label);
  await tester.ensureVisible(field);
  await tester.enterText(field, value);
  await tester.pump();
}

Future<void> _button(WidgetTester tester, String label) async {
  final button = find.widgetWithText(FilledButton, label);
  await tester.ensureVisible(button);
  await tester.tap(button);
  await tester.pumpAndSettle();
}

Future<void> _nav(
  WidgetTester tester,
  String label, {
  bool settle = true,
}) async {
  final navigation = find.byKey(ValueKey('nav-$label'));
  await tester.ensureVisible(navigation);
  await tester.tap(navigation);
  if (settle) {
    await tester.pumpAndSettle();
  } else {
    await tester.pump();
  }
}

void main() {
  late Directory temp;
  late AppPaths paths;
  late LocalStore store;
  late _ControlledAi ai;
  late _GuiState state;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('learngraph_gui_');
    paths = AppPaths.initialize(
      dataDirOverride: Directory('${temp.path}/LearnGraphData'),
    );
    store = LocalStore(paths)..load();
    const settings = AppSettings(themeMode: 'light');
    ai = _ControlledAi(settings);
    state = _GuiState(paths: paths, store: store, settings: settings, ai: ai);
  });

  tearDown(() {
    ai.dispose();
    state.dispose();
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  Future<void> start(
    WidgetTester tester, {
    Size size = const Size(1280, 800),
  }) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = size;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(LearnGraphApp(state: state));
    await tester.pumpAndSettle();
  }

  LocalStore reload() => LocalStore(paths)..load();

  testWidgets('最小窗口六节点图谱可平移到远端节点并长按拖动保存', (tester) async {
    final graph = store.createGraph('六节点图谱');
    for (var i = 0; i < 6; i++) {
      store.addNode(graph, '节点 $i');
    }
    state.activeGraphId = graph.id;
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '知识图谱');
    final canvas = find.byKey(const ValueKey('graph-canvas'));
    final target = graph.nodes[3];
    await tester.dragFrom(const Offset(600, 400), const Offset(-300, 0));
    await tester.pumpAndSettle();
    final box = tester.renderObject<RenderBox>(canvas);
    final position = box.localToGlobal(Offset(target.x, target.y));
    expect(position.dx, lessThan(960));
    expect(position.dx, greaterThan(300));
    await tester.tapAt(position);
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.text('节点 3'), findsOneWidget);
    expect(find.byTooltip('编辑'), findsOneWidget);
    final before = Offset(target.x, target.y);
    final gesture = await tester.startGesture(position);
    await tester.pump(const Duration(milliseconds: 650));
    await gesture.moveBy(const Offset(30, 30));
    await tester.pump();
    await gesture.up();
    await tester.pumpAndSettle();
    expect(Offset(target.x, target.y), isNot(before));
    final restored = reload().graphById(graph.id)!.nodes[3];
    expect(restored.x, target.x);
    expect(restored.y, target.y);
    expect(tester.takeException(), isNull);
  });

  testWidgets('数据替换重建页面后，旧流式任务不会写回新数据', (tester) async {
    final session = state.startSession(title: '替换前对话');
    await start(tester);
    await _nav(tester, '学习对话');
    final input = find.byWidgetPredicate(
      (w) =>
          w is TextField && w.decoration?.hintText?.startsWith('输入问题') == true,
    );
    await tester.enterText(input, '替换数据时等待中的问题');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    store.sessions.clear();
    store.save();
    state.activeSessionId = null;
    state.dataRevision++;
    state.notify();
    await tester.pumpAndSettle();
    ai.requests.single.finish('旧请求的回复');
    await tester.pumpAndSettle();
    expect(store.sessions, isEmpty);
    expect(reload().sessionById(session.id), isNull);
    expect(find.text('旧请求的回复'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  for (final size in [const Size(1280, 800), const Size(960, 640)]) {
    testWidgets(
      '九个导航页在 ${size.width.toInt()}x${size.height.toInt()} 窗口显示完整且无布局异常',
      (tester) async {
        final graph = store.createGraph('线性代数');
        final node = store.addNode(graph, '秩与零空间');
        state.activeGraphId = graph.id;
        state.activeSessionId = store
            .createSession(graphId: graph.id, nodeId: node.id)
            .id;
        store.addExercise(
          Exercise(
            id: 'layout-ex',
            question: '矩阵的秩是什么？',
            options: ['A', 'B'],
            answer: 'A',
          ),
        );
        store.addResource(
          LearningResource(
            id: 'layout-res',
            title: '课堂笔记',
            content: '用二维投影理解零空间。',
          ),
        );
        store.addMemory(
          '秩加零空间维数等于定义域维数。',
          tags: ['线性代数', '维数公式', '易错知识点', '复习记录'],
        );
        store.addReflection('理解维数公式', '明天用具体矩阵验证。', linkedNodeId: node.id);
        store.addGoal('掌握维数公式', detail: '先做二维例子再推广。', targetMinutes: 60);
        store.addSlot('晚间线性代数学习', 2, 20 * 60, 45);
        await start(tester, size: size);
        const pages = [
          '概览',
          '知识图谱',
          '学习对话',
          '练习',
          '资料库',
          '记忆',
          '反思',
          '目标与日程',
          '设置',
        ];
        for (var i = 0; i < pages.length; i++) {
          await _nav(tester, pages[i]);
          expect(state.pageIndex, i);
          expect(find.widgetWithText(AppBar, pages[i]), findsOneWidget);
          expect(
            tester.takeException(),
            isNull,
            reason: '${pages[i]} 在 $size 应完整布局',
          );
        }
      },
    );
  }

  testWidgets('图谱节点创建编辑连线状态与删除均写盘，切页保留当前选择', (tester) async {
    await start(tester);
    await _nav(tester, '知识图谱');
    await _button(tester, '创建第一个图谱');
    await tester.tap(find.text('新建图谱'));
    await tester.pumpAndSettle();
    await _fill(tester, '图谱名称', 'GUI 图谱');
    await _button(tester, '创建');
    final graph = store.graphs.first;

    Future<void> addNode(String title) async {
      await _button(tester, '添加知识点');
      await _fill(tester, '知识点名称', title);
      await _fill(tester, '备注（可选）', '$title 的解释');
      await _button(tester, '添加');
    }

    await addNode('节点甲');
    await addNode('节点乙');
    final first = graph.nodes.first;
    final canvas = find.byKey(const ValueKey('graph-canvas'));
    await tester.tapAt(tester.getTopLeft(canvas) + Offset(first.x, first.y));
    await tester.pump(const Duration(milliseconds: 350));
    await tester.tap(find.byTooltip('编辑'));
    await tester.pumpAndSettle();
    await _fill(tester, '名称', '节点甲已编辑');
    await _fill(tester, '备注', '编辑后的持久化说明');
    await _button(tester, '保存');
    await tester.tap(find.byTooltip('切换掌握状态'));
    await tester.pumpAndSettle();
    expect(first.status, NodeStatus.learning);
    await tester.tap(find.byTooltip('连线到…'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('节点乙'));
    await tester.pumpAndSettle();
    expect(graph.edges.single.from, first.id);
    await _nav(tester, '概览');
    await _nav(tester, '知识图谱');
    expect(find.text('编辑后的持久化说明'), findsOneWidget);
    expect(find.byTooltip('编辑'), findsOneWidget);
    final restored = reload().graphById(graph.id)!;
    expect(restored.nodes.first.title, '节点甲已编辑');
    expect(restored.nodes.first.status, NodeStatus.learning);
    expect(restored.edges, hasLength(1));

    await tester.tap(find.byTooltip('删除'));
    await tester.pumpAndSettle();
    expect(graph.nodes.map((n) => n.title), ['节点乙']);
    expect(graph.edges, isEmpty);
    expect(find.byTooltip('编辑'), findsNothing);
    expect(reload().graphById(graph.id)!.nodes, hasLength(1));
    await tester.tap(find.byTooltip('删除当前图谱'));
    await tester.pumpAndSettle();
    await _button(tester, '删除');
    expect(state.activeGraphId, store.graphs.single.id);
    expect(reload().graphById(graph.id), isNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('离线手动出题、正确错误反馈与简答记录持久化，切页保留作答', (tester) async {
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '练习');
    await _button(tester, '手动出题');
    await _fill(tester, '题干', '2 + 2 等于多少？');
    await _fill(tester, '选项', '3\n4\n5');
    await _fill(tester, '正确选项（与某行完全一致）', '4');
    await _fill(tester, '解析（可选）', '两个二相加得到四。');
    await _button(tester, '保存');
    await _button(tester, '提交答案');
    expect(find.text('请先作答。'), findsOneWidget);
    await tester.tap(find.text('4'));
    await tester.pumpAndSettle();
    await _nav(tester, '记忆');
    await _nav(tester, '练习');
    await _button(tester, '提交答案');
    expect(store.attempts.single.correct, isTrue);
    expect(find.text('回答正确'), findsOneWidget);
    expect(find.text('两个二相加得到四。'), findsOneWidget);
    await _nav(tester, '概览');
    await _nav(tester, '练习');
    expect(find.text('回答正确'), findsOneWidget);
    await tester.tap(find.text('再答一次'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('3'));
    await _button(tester, '提交答案');
    expect(find.text('再想想'), findsOneWidget);
    expect(store.attempts.first.correct, isFalse);

    await _button(tester, '手动出题');
    await tester.tap(find.text('简答题'));
    await tester.pumpAndSettle();
    await _fill(tester, '题干', '写出 Dart 的英文名称');
    await _fill(tester, '参考答案', 'Dart');
    await _button(tester, '保存');
    await _fill(tester, '你的答案', '  DART  ');
    await _button(tester, '提交答案');
    final restored = reload();
    expect(restored.exercises, hasLength(2));
    expect(restored.attempts, hasLength(3));
    expect(restored.correctAttempts, 2);
    expect(ai.requests, isEmpty, reason: '手动出题与判题应离线完成');
    expect(tester.takeException(), isNull);
  });

  testWidgets('资料、记忆、反思保存与草稿跨页保留，磁盘重载保持内容', (tester) async {
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '资料库');
    await _button(tester, '粘贴文本');
    await _fill(tester, '标题', '矩阵笔记');
    await _fill(tester, '正文', '线性变换将向量映射到像空间。');
    await _button(tester, '保存');
    expect(store.resources.single.content, contains('像空间'));
    await _nav(tester, '记忆');
    await _fill(tester, '新增记忆', '秩与零空间维数之和保持不变。');
    await _fill(tester, '标签（逗号分隔）', '矩阵，维数');
    await _nav(tester, '反思');
    await _fill(tester, '标题', '今天的收获');
    await _fill(tester, '正文', '用具体二维投影理解抽象概念。');
    await _nav(tester, '记忆');
    expect(
      tester.widget<TextField>(_field('新增记忆')).controller!.text,
      contains('零空间'),
    );
    await _button(tester, '保存记忆');
    await _nav(tester, '反思');
    expect(tester.widget<TextField>(_field('标题')).controller!.text, '今天的收获');
    await _button(tester, '保存');
    final restored = reload();
    expect(restored.resources.single.title, '矩阵笔记');
    expect(restored.memories.single.tags, ['矩阵', '维数']);
    expect(restored.reflections.single.content, contains('二维投影'));
    expect(ai.requests, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('目标加时属于点击的卡片，周学习日程和开关持久化', (tester) async {
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '目标与日程');
    Future<void> addGoal(String title) async {
      await tester.tap(find.text('新目标'));
      await tester.pumpAndSettle();
      await _fill(tester, '目标', title);
      await _fill(tester, '说明（可选）', '完成对应练习。');
      await _fill(tester, '计划投入（分钟）', '60');
      await _button(tester, '创建');
    }

    await addGoal('先创建的目标');
    await addGoal('后创建的目标');
    final olderCard = find.ancestor(
      of: find.text('先创建的目标'),
      matching: find.byType(Card),
    );
    final addTime = find.descendant(
      of: olderCard,
      matching: find.byTooltip('记录 15 分钟'),
    );
    await tester.ensureVisible(addTime);
    await tester.tap(addTime);
    await tester.pumpAndSettle();
    expect(store.goals.first.doneMinutes, 0);
    expect(store.goals.last.doneMinutes, 15);
    await _button(tester, '加学习时段');
    await _fill(tester, '名称', '矩阵专项复习');
    await _button(tester, '添加');
    final toggle = find.byType(Switch);
    await tester.ensureVisible(toggle);
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    await _nav(tester, '概览');
    await _nav(tester, '目标与日程');
    final restored = reload();
    expect(restored.goals.last.doneMinutes, 15);
    expect(restored.goals.first.doneMinutes, 0);
    expect(restored.slots.single.title, '矩阵专项复习');
    expect(restored.slots.single.weekday, 1);
    expect(restored.slots.single.minuteOfDay, 1200);
    expect(restored.slots.single.enabled, isFalse);
    expect(tester.takeException(), isNull);
  });

  testWidgets('设置输入跨页保留并保存到 exe 数据目录配置', (tester) async {
    await start(tester);
    await _nav(tester, '设置');
    await _fill(tester, '模型名称', 'gui-local-model');
    await _nav(tester, '概览');
    await _nav(tester, '设置');
    expect(
      tester.widget<TextField>(_field('模型名称')).controller!.text,
      'gui-local-model',
    );
    await _button(tester, '保存');
    final settings = SettingsStore(paths).load();
    expect(settings.model, 'gui-local-model');
    expect(paths.settingsFile.parent.path, paths.root.path);
    expect(paths.databaseFile.parent.path, paths.root.path);
    expect(ai.requests, isEmpty);
  });

  testWidgets('停止后立即重发时，旧流式响应不会覆盖新任务状态', (tester) async {
    final session = state.startSession(title: '重试会话');
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '学习对话');
    final composer = find.byWidgetPredicate(
      (w) =>
          w is TextField && w.decoration?.hintText?.startsWith('输入问题') == true,
    );

    await tester.enterText(composer, '旧问题');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(ai.requests, hasLength(1));
    await tester.tap(find.byTooltip('停止生成'));
    await tester.pump();

    await tester.enterText(composer, '新问题');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(ai.requests, hasLength(2));
    ai.requests[0].finish('过期回复');
    await tester.pump();
    expect(find.text('过期回复'), findsNothing);
    expect(find.byTooltip('停止生成'), findsOneWidget);

    ai.requests[1].onDelta('新任务增量');
    await tester.pump();
    expect(find.text('新任务增量'), findsOneWidget);
    ai.requests[1].finish('新任务完整回复');
    await tester.pumpAndSettle();
    expect(reload().sessionById(session.id)!.messages.last.content, '新任务完整回复');
    expect(tester.takeException(), isNull);
  });

  testWidgets('删除正在生成的会话会释放输入且旧响应不会写入其他会话', (tester) async {
    final remaining = state.startSession(title: '保留会话');
    final deleted = store.createSession(title: '删除中会话');
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '学习对话');
    await tester.tap(find.text('删除中会话'));
    await tester.pump();
    final composer = find.byWidgetPredicate(
      (w) =>
          w is TextField && w.decoration?.hintText?.startsWith('输入问题') == true,
    );
    await tester.enterText(composer, '删除前的问题');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(ai.requests, hasLength(1));

    await tester.tap(find.byTooltip('删除会话').first);
    await tester.pumpAndSettle();
    expect(find.byTooltip('发送'), findsOneWidget);
    ai.requests[0].finish('已删除会话的迟到回复');
    await tester.pump();
    expect(store.sessionById(deleted.id), isNull);
    expect(
      remaining.messages.where((m) => m.role == MessageRole.assistant),
      isEmpty,
    );

    await tester.enterText(composer, '剩余会话新问题');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(ai.requests, hasLength(2));
    ai.requests[1].finish('剩余会话回复');
    await tester.pumpAndSettle();
    expect(reload().sessionById(remaining.id)!.messages.last.content, '剩余会话回复');
    expect(tester.takeException(), isNull);
  });

  testWidgets('对话生成切换页面与会话时不串回复，完成后写盘', (tester) async {
    final original = state.startSession(title: '原会话');
    final other = store.createSession(title: '另一个会话');
    await start(tester, size: const Size(960, 640));
    await _nav(tester, '学习对话');
    final composer = find.byWidgetPredicate(
      (w) =>
          w is TextField && w.decoration?.hintText?.startsWith('输入问题') == true,
    );
    await tester.enterText(composer, '解释零空间');
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(ai.requests, hasLength(1));
    ai.requests.single.onDelta('生成中的内容');
    await tester.pump();
    await tester.tap(find.text('另一个会话'));
    await tester.pump();
    expect(find.text('生成中的内容'), findsNothing, reason: '流式内容应只属于发起它的会话');
    await _nav(tester, '资料库');
    ai.requests.single.finish('完整的本地测试回复');
    await tester.pumpAndSettle();
    await _nav(tester, '学习对话');
    await tester.tap(find.text('原会话'));
    await tester.pumpAndSettle();
    expect(find.text('完整的本地测试回复'), findsOneWidget);
    expect(
      reload().sessionById(original.id)!.messages.last.content,
      '完整的本地测试回复',
    );
    expect(reload().sessionById(other.id)!.messages, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('AI 生成图谱严格解析后落盘，错误输出保持原数据', (tester) async {
    await start(tester);
    await _nav(tester, '知识图谱');
    await _button(tester, '创建第一个图谱');
    final originalCount = store.graphs.length;
    Future<void> begin() async {
      await tester.tap(find.text('AI 生成图谱'));
      await tester.pumpAndSettle();
      await _fill(tester, '学习主题', '线性代数入门');
      final button = find.widgetWithText(FilledButton, '生成');
      await tester.tap(button);
      await tester.pump();
    }

    await begin();
    await _nav(tester, '概览', settle: false);
    ai.requests.last.finish(
      '{"title":"AI 线代图谱","nodes":[{"id":"rank","title":"秩","summary":"独立列的数量"},{"id":"null","title":"零空间"}],"edges":[{"from":"rank","to":"null","label":"联系"}]}',
    );
    await tester.pumpAndSettle();
    final restored = reload();
    expect(restored.graphs.length, originalCount + 1);
    expect(restored.graphs.first.title, 'AI 线代图谱');
    expect(restored.graphs.first.nodes, hasLength(2));
    expect(
      restored.graphs.first.edges.single.from,
      restored.graphs.first.nodes.first.id,
    );
    await _nav(tester, '知识图谱');
    await begin();
    ai.requests.last.finish(
      '{"title":"坏图谱","nodes":[{"id":"x","title":"节点"}],"edges":[{"from":"x","to":"missing"}]}',
    );
    await tester.pumpAndSettle();
    expect(reload().graphs.length, originalCount + 1);
    expect(find.textContaining('解析'), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('导入本地文本与 DOCX，PDF 显示格式说明并保持库不变', (tester) async {
    final textFile = File('${temp.path}/笔记.md')..writeAsStringSync('文本资料内容');
    final xml =
        '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>正交 &amp; 投影</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>';
    final bytes = xml.codeUnits;
    // DOCX 中 XML 采用 UTF-8。
    final archive = Archive()
      ..addFile(ArchiveFile.string('word/document.xml', xml));
    final docx = File('${temp.path}/课堂.docx')
      ..writeAsBytesSync(ZipEncoder().encode(archive)!);
    final pdf = File('${temp.path}/扫描.pdf')
      ..writeAsBytesSync([37, 80, 68, 70, 0, 255]);
    expect(bytes, isNotEmpty);
    await start(tester);
    await _nav(tester, '资料库');
    Future<void> import(String path) async {
      await tester.tap(find.text('导入文件'));
      await tester.pumpAndSettle();
      await _fill(tester, '文件路径', path);
      await _button(tester, '导入');
    }

    await import(textFile.path);
    await import(docx.path);
    expect(store.resources.first.content, '正交 & 投影\n第二段');
    await import(pdf.path);
    expect(store.resources, hasLength(2));
    expect(find.textContaining('PDF'), findsWidgets);
    expect(reload().resources, hasLength(2));
    expect(paths.attachmentsDir.listSync(), hasLength(2));
    await tester.tap(find.byTooltip('就这份资料对话'));
    await tester.pumpAndSettle();
    expect(state.activeSession!.messages.single.content, contains('正交 & 投影'));
    expect(reload().sessions.first.messages.single.content, contains('第二段'));
    expect(tester.takeException(), isNull);
  });
}
