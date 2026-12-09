import 'package:flutter/services.dart';

/// 桌面平台小型桥接，无文件选择插件和浏览器依赖。
class DesktopBridge {
  static const _channel = MethodChannel('learngraph/desktop');

  static Future<String?> openFile({
    bool jsonOnly = false,
    bool backup = false,
  }) => _channel.invokeMethod<String>('openFile', {
    'kind': backup ? 'backup' : (jsonOnly ? 'json' : 'document'),
  });
}
