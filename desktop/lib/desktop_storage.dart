import 'dart:io';

/// A marker opts a complete release directory into portable storage.
/// Unmarked installations keep the existing per-user profile and upgrade path.
class DesktopStorage {
  DesktopStorage._(this.root, this.portable);

  static const markerName = 'learngraph.portable';
  final Directory root;
  final bool portable;

  static DesktopStorage resolve({
    required String executable,
    required String? localAppData,
    required String? applicationSupport,
  }) {
    final folder = File(executable).absolute.parent;
    if (File('${folder.path}${Platform.pathSeparator}$markerName')
        .existsSync()) {
      return DesktopStorage._(
        Directory('${folder.path}${Platform.pathSeparator}LearnGraphData'),
        true,
      );
    }
    final userData = applicationSupport ?? localAppData;
    if (userData == null || userData.isEmpty) {
      throw StateError(
        Platform.isMacOS ? '找不到 macOS 应用支持目录。' : '找不到 Windows 本地应用数据目录。',
      );
    }
    return DesktopStorage._(
      Directory('$userData${Platform.pathSeparator}LearnGraphDesktop'),
      false,
    );
  }

  Future<void> prepare() async {
    await root.create(recursive: true);
    if (portable) {
      await Directory('${root.path}/cache/tmp').create(recursive: true);
      await Directory('${root.path}/cache/pycache').create(recursive: true);
      await Directory('${root.path}/WebView2').create(recursive: true);
    }
  }

  // Keep bytecode writes out of the signed macOS bundle and portable tree.
  List<String> get pythonOptions => portable || Platform.isMacOS ? const ['-B'] : const [];

  Map<String, String> get environment => portable
      ? {'TEMP': '${root.path}/cache/tmp', 'TMP': '${root.path}/cache/tmp'}
      : const {};
}
