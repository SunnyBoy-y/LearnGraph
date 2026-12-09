import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/core/app_paths.dart';
import 'package:learngraph_desktop/core/app_state.dart';
import 'package:learngraph_desktop/core/backup_service.dart';
import 'package:learngraph_desktop/core/local_store.dart';
import 'package:learngraph_desktop/core/settings.dart';

void main() {
  late Directory directory;
  late AppState state;

  setUp(() {
    directory = Directory.systemTemp.createTempSync('learngraph_backup_');
    final paths = AppPaths.initialize(
      dataDirOverride: Directory('${directory.path}/portable/LearnGraphData'),
    );
    state = AppState(
      paths: paths,
      store: LocalStore(paths)..load(),
      settings: const AppSettings(apiKey: 'local-test-secret'),
    );
  });
  tearDown(() {
    state.dispose();
    directory.deleteSync(recursive: true);
  });

  test('首次运行即创建配置与主数据文件，写入探针不遗留', () {
    expect(state.paths.databaseFile.existsSync(), isTrue);
    expect(state.paths.settingsFile.existsSync(), isTrue);
    expect(
      state.paths.root.listSync().where(
        (f) => f.path.contains('.write-probe-'),
      ),
      isEmpty,
    );
  });

  test('备份包含数据和附件，排除API Key', () {
    state.store.createGraph('便携图谱');
    File('${state.paths.attachmentsDir.path}/note.txt')
        .writeAsStringSync('中文附件');
    final file = state.exportBackup();
    final decoded = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    expect(file.parent.path, state.paths.exportsDir.path);
    expect(decoded['settings']['apiKey'], '');
    expect(file.readAsStringSync(), isNot(contains('local-test-secret')));
    final contents = BackupService.read(file);
    expect(contents.data['graphs'][0]['title'], '便携图谱');
    expect(utf8.decode(contents.attachments['note.txt']!), '中文附件');
  });

  test('恢复替换数据及附件、保留本地密钥、生成恢复前备份和原包存档', () async {
    state.store.createGraph('待恢复图谱');
    File('${state.paths.attachmentsDir.path}/first.txt')
        .writeAsStringSync('原件');
    final file = state.exportBackup();
    state.store.createGraph('恢复后应移除');
    File('${state.paths.attachmentsDir.path}/second.txt')
        .writeAsStringSync('待替换');
    final result = await state.restoreBackup(file);
    expect(state.store.graphs.map((g) => g.title), ['待恢复图谱']);
    expect(
      File('${state.paths.attachmentsDir.path}/first.txt').readAsStringSync(),
      '原件',
    );
    expect(
      File('${state.paths.attachmentsDir.path}/second.txt').existsSync(),
      isFalse,
    );
    expect(state.settings.apiKey, 'local-test-secret');
    expect(result.join(), contains('恢复前自动备份'));
    expect(state.paths.dir('imports').listSync(), hasLength(1));
    final reloaded = LocalStore(state.paths)..load();
    expect(reloaded.graphs.single.title, '待恢复图谱');
  });

  test('损坏导入保留当前内存与磁盘', () async {
    state.store.createGraph('保留图谱');
    final original = state.paths.databaseFile.readAsStringSync();
    final file = File('${directory.path}/broken.json')..writeAsStringSync('{');
    await expectLater(state.restoreBackup(file), throwsFormatException);
    expect(state.store.graphs.single.title, '保留图谱');
    expect(state.paths.databaseFile.readAsStringSync(), original);
  });

  test('附件路径越界被阻止且不产生外部文件', () async {
    final file = state.exportBackup();
    final decoded = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    decoded['attachments'] = {'../outside.txt': base64Encode(utf8.encode('x'))};
    file.writeAsStringSync(jsonEncode(decoded));
    await expectLater(state.restoreBackup(file), throwsFormatException);
    expect(File('${state.paths.root.path}/outside.txt').existsSync(), isFalse);
  });

  test('恢复不同模型服务时不把当前API Key交给另一个地址', () async {
    final file = state.exportBackup();
    final decoded = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    decoded['settings']['baseUrl'] = 'https://different.example/v1';
    file.writeAsStringSync(jsonEncode(decoded));
    await state.restoreBackup(file);
    expect(state.settings.baseUrl, 'https://different.example/v1');
    expect(state.settings.apiKey, '');
  });

  test('未知数据版本在替换前被验证', () async {
    state.store.createGraph('保持原样');
    final file = state.exportBackup();
    final decoded = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    decoded['data']['version'] = 999;
    file.writeAsStringSync(jsonEncode(decoded));
    await expectLater(state.restoreBackup(file), throwsFormatException);
    expect(state.store.graphs.single.title, '保持原样');
  });
}
