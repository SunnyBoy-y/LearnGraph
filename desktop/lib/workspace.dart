import 'dart:io';

const defaultWorkspace = 'http://127.0.0.1:18000';

/// The React router and API both use root-relative paths.
String workspaceOrigin(String input) {
  final text = input.trim();
  final uri = Uri.tryParse(text);
  if (uri == null ||
      (uri.scheme != 'http' && uri.scheme != 'https') ||
      uri.host.isEmpty ||
      uri.authority.contains('@') ||
      RegExp(r'[\s\\\x00-\x1f]').hasMatch(text) ||
      uri.hasQuery ||
      uri.hasFragment ||
      (uri.path.isNotEmpty && uri.path != '/')) {
    throw const FormatException(
      '请输入完整的 HTTP 或 HTTPS 服务根地址，例如 http://127.0.0.1:18000。',
    );
  }
  if (uri.port < 1 || uri.port > 65535) {
    throw const FormatException('端口必须在 1 到 65535 之间。');
  }
  return uri.origin;
}

/// Only the last working origin is stored here. Site data belongs to WebView2.
class WorkspaceSettings {
  WorkspaceSettings(this.file);

  factory WorkspaceSettings.forUser() {
    final root = Platform.environment['LOCALAPPDATA'];
    return WorkspaceSettings(
      root == null || root.isEmpty
          ? null
          : File(
              '$root${Platform.pathSeparator}LearnGraph${Platform.pathSeparator}workspace.txt',
            ),
    );
  }

  final File? file;

  Future<String?> load() async {
    final target = file;
    if (target == null) return null;
    try {
      return workspaceOrigin(await target.readAsString());
    } on FileSystemException {
      return null;
    } on FormatException {
      return null;
    }
  }

  Future<void> save(String origin) async {
    final target = file;
    if (target == null) return;
    await target.parent.create(recursive: true);
    final temp = File('${target.path}.$pid.tmp');
    try {
      await temp.writeAsString(workspaceOrigin(origin), flush: true);
      await temp.rename(target.path);
    } finally {
      if (await temp.exists()) await temp.delete();
    }
  }
}
