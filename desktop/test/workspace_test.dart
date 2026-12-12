import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/workspace.dart';

const valid = 'http://127.0.0.1:18762/__desktop/start/'
    '0123456789012345678901234567890123456789-_-';

void main() {
  test('accepts a well-formed local startup ticket', () {
    expect(parseDesktopLaunchLine(jsonEncode({'url': valid})), Uri.parse(valid));
    final dynamicPort = valid.replaceFirst(':18762', ':49152');
    expect(parseDesktopLaunchLine(jsonEncode({'url': dynamicPort})), Uri.parse(dynamicPort));
  });

  test('ignores status output, external URLs and malformed tickets', () {
    for (final url in [
      'https://127.0.0.1:18762/__desktop/start/a',
      valid.replaceFirst(':18762', ':0'),
      valid.replaceFirst(':18762', ':65536'),
      valid.replaceFirst(':18762', ':018762'),
      valid.replaceFirst(':18762', ''),
      valid.replaceFirst('127.0.0.1', 'example.org'),
      valid.replaceFirst('127.0.0.1', 'user@127.0.0.1'),
      'relative/path',
      '$valid?query=1',
      '$valid#fragment',
      valid.substring(0, valid.length - 1),
    ]) {
      expect(parseDesktopLaunchLine(jsonEncode({'url': url})), isNull, reason: url);
    }
    expect(parseDesktopLaunchLine('background worker started'), isNull);
    expect(parseDesktopLaunchLine('{"url": 1}'), isNull);
  });
}
