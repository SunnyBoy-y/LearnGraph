import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/desktop_storage.dart';

void main() {
  late Directory directory;

  setUp(() async {
    directory = await Directory.systemTemp.createTemp('LearnGraph storage 中文 ');
  });
  tearDown(() async {
    await directory.delete(recursive: true);
  });

  test('unmarked packages keep the installed per-user profile', () async {
    final appData = '${directory.path}/user';
    final storage = DesktopStorage.resolve(
      executable: '${directory.path}/program/learngraph.exe',
      localAppData: appData,
      applicationSupport: null,
    );
    expect(storage.portable, isFalse);
    expect(storage.root.parent.path, Directory(appData).path);
    expect(
      storage.root.uri.pathSegments.where((part) => part.isNotEmpty).last,
      'LearnGraphDesktop',
    );
    expect(storage.environment, isEmpty);
    expect(storage.pythonOptions, isEmpty);
    await storage.prepare();
    expect(await storage.root.exists(), isTrue);
  });

  test('application support path is portable across desktop platforms', () {
    final storage = DesktopStorage.resolve(
      executable: '${directory.path}/learngraph',
      localAppData: '${directory.path}/windows',
      applicationSupport: '${directory.path}/Application Support',
    );
    expect(storage.root.parent.path, '${directory.path}/Application Support');
  });

  test(
    'marker selects the executable sibling independently of current directory',
    () async {
      final program = await Directory('${directory.path}/程序 目录').create();
      await File('${program.path}/${DesktopStorage.markerName}')
          .writeAsString('');
      final storage = DesktopStorage.resolve(
        executable: '${program.path}/learngraph.exe',
        localAppData: null,
        applicationSupport: null,
      );
      expect(storage.portable, isTrue);
      expect(storage.root.parent.path, program.path);
      await storage.prepare();
      for (final suffix in ['cache/tmp', 'cache/pycache', 'WebView2']) {
        expect(
          await Directory('${storage.root.path}/$suffix').exists(),
          isTrue,
        );
      }
      expect(storage.environment['TEMP'], '${storage.root.path}/cache/tmp');
      expect(storage.environment['TMP'], storage.environment['TEMP']);
      expect(storage.pythonOptions, [
        '-X',
        'pycache_prefix=${storage.root.path}/cache/pycache',
      ]);
      expect(
        await Directory('${directory.path}/LearnGraphDesktop').exists(),
        isFalse,
      );
    },
  );

  test(
    'a directory named as the marker does not enable portable storage',
    () async {
      await Directory('${directory.path}/${DesktopStorage.markerName}')
          .create();
      final storage = DesktopStorage.resolve(
        executable: '${directory.path}/learngraph.exe',
        localAppData: '${directory.path}/user',
        applicationSupport: null,
      );
      expect(storage.portable, isFalse);
    },
  );

  test('unmarked packages still require LOCALAPPDATA', () {
    expect(
      () => DesktopStorage.resolve(
        executable: '${directory.path}/learngraph.exe',
        localAppData: null,
        applicationSupport: null,
      ),
      throwsStateError,
    );
  });

  test(
    'a blocked portable data directory fails without a per-user fallback',
    () async {
      await File('${directory.path}/${DesktopStorage.markerName}')
          .writeAsString('');
      await File('${directory.path}/LearnGraphData').writeAsString('blocked');
      final storage = DesktopStorage.resolve(
        executable: '${directory.path}/learngraph.exe',
        localAppData: '${directory.path}/user',
        applicationSupport: null,
      );
      await expectLater(storage.prepare(), throwsA(isA<FileSystemException>()));
      expect(await Directory('${directory.path}/user').exists(), isFalse);
    },
  );
}
