import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:learngraph_desktop/core/app_paths.dart';
import 'package:learngraph_desktop/core/app_state.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/settings.dart';
import 'package:learngraph_desktop/ui/shell.dart';

void main() {
  late Directory temp;
  late AppState state;
  const channel = MethodChannel('learngraph/desktop');
  setUp(() {
    temp = Directory.systemTemp.createTempSync('learngraph_settings_');
    final paths = AppPaths.initialize(dataDirOverride: temp);
    state = AppState(
      paths: paths,
      store: LocalStore(paths)..load(),
      settings: const AppSettings(),
    );
  });
  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
    state.dispose();
    temp.deleteSync(recursive: true);
  });
  Future<void> openSettings(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(LearnGraphApp(state: state));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('nav-设置')));
    await tester.pumpAndSettle();
  }

  Future<void> press(WidgetTester tester, String text) async {
    final button = find.widgetWithText(OutlinedButton, text);
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await tester.tap(button);
    await tester.pumpAndSettle();
  }

  testWidgets('设置GUI导出调用去密钥备份，文件在exports目录', (tester) async {
    state.store.createGraph('设置导出图谱');
    state.updateSettings(state.settings.copyWith(apiKey: 'secret-fixture'));
    await openSettings(tester);
    await press(tester, '导出全部数据');
    final files = state.paths.exportsDir.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    expect(files.single.readAsStringSync(), contains('设置导出图谱'));
    expect(files.single.readAsStringSync(), isNot(contains('secret-fixture')));
    expect(tester.takeException(), isNull);
  });

  testWidgets('恢复GUI通过平台选择器选包并确认替换，重建后显示导入结果', (tester) async {
    state.store.createGraph('需恢复内容');
    final source = state.exportBackup();
    state.store.createGraph('导入前新增内容');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          expect(call.method, 'openFile');
          expect(call.arguments, {'kind': 'backup'});
          return source.path;
        });
    await openSettings(tester);
    await press(tester, '恢复/导入');
    expect(find.text('恢复备份或导入工作区？'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '确认导入'));
    await tester.pumpAndSettle();
    expect(state.store.graphs.map((g) => g.title), ['需恢复内容']);
    expect(state.dataRevision, 1);
    expect(find.text('导入完成'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('恢复GUI选择后取消不修改当前库', (tester) async {
    state.store.createGraph('保留内容');
    final source = state.exportBackup();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (_) async => source.path);
    await openSettings(tester);
    await press(tester, '恢复/导入');
    await tester.tap(find.widgetWithText(TextButton, '取消'));
    await tester.pumpAndSettle();
    expect(state.dataRevision, 0);
    expect(state.store.graphs.single.title, '保留内容');
    expect(state.paths.dir('imports').listSync(), isEmpty);
  });

  testWidgets('非法模型地址显示错误并保持现有配置', (tester) async {
    await openSettings(tester);
    final field = find.byWidgetPredicate(
      (w) => w is TextField && w.decoration?.labelText == '服务地址（Base URL）',
    );
    await tester.enterText(field, 'not-an-http-url');
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();
    expect(state.settings.baseUrl, const AppSettings().baseUrl);
    expect(find.textContaining('设置未保存'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
