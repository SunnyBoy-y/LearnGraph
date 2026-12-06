import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/main.dart';
import 'package:learngraph_desktop/workspace.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('accepts service roots and normalizes default ports', () {
    expect(workspaceOrigin('  HTTP://LOCALHOST:80/ '), 'http://localhost');
    expect(
      workspaceOrigin('https://example.org:8443'),
      'https://example.org:8443',
    );
    expect(workspaceOrigin('http://[::1]:18000'), 'http://[::1]:18000');
  });

  test('rejects API paths, credentials, fragments and invalid ports', () {
    for (final input in [
      '',
      'localhost:8000',
      'file:///tmp',
      'https://user@host',
      'http://host/?token=x',
      'http://host/#x',
      'http://host/api/v1',
      'http://host:65536',
      'http://host:0',
      r'http://host\foo',
    ]) {
      expect(
        () => workspaceOrigin(input),
        throwsFormatException,
        reason: input,
      );
    }
  });

  test(
    'persists only a validated origin and recovers from corrupt settings',
    () async {
      final folder = await Directory.systemTemp.createTemp(
        'learngraph-settings-',
      );
      addTearDown(() => folder.delete(recursive: true));
      final file = File('${folder.path}/workspace.txt');
      final settings = WorkspaceSettings(file);
      expect(await settings.load(), isNull);
      await settings.save(defaultWorkspace);
      await settings.save('https://example.org/');
      expect(await settings.load(), 'https://example.org');
      await file.writeAsString('https://user:secret@host/');
      expect(await settings.load(), isNull);
    },
  );

  testWidgets(
    'connects to the configured origin and allows retry after a native failure',
    (tester) async {
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      final calls = <MethodCall>[];
      messenger.setMockMethodCallHandler(desktopChannel, (call) async {
        calls.add(call);
        if (calls.length == 1)
          throw PlatformException(code: 'connect', message: '服务连接失败');
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(desktopChannel, null),
      );
      await tester.pumpWidget(
        LearnGraphDesktop(settings: WorkspaceSettings(null)),
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'https://example.org/dev');
      await tester.tap(find.text('打开工作区'));
      await tester.pumpAndSettle();
      expect(calls, isEmpty);
      await tester.enterText(find.byType(TextField), ' https://example.org/ ');
      await tester.tap(find.text('打开工作区'));
      await tester.pumpAndSettle();
      expect(find.text('服务连接失败'), findsOneWidget);
      await tester.tap(find.text('打开工作区'));
      await tester.pumpAndSettle();
      expect(calls.map((call) => call.method), [
        'openWorkspace',
        'openWorkspace',
      ]);
      expect(calls.last.arguments, {'url': 'https://example.org'});
      expect(find.text('服务连接失败'), findsNothing);
    },
  );
}
