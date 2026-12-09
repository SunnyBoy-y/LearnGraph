import 'dart:io';

import 'package:path/path.dart' as p;

/// 应用运行时目录。
///
/// 所有运行期产生的文件（配置、数据库、上传资料、日志、导出）都放在可执行
/// 文件所在目录下的 `LearnGraphData` 子目录内，不写入用户漫游目录。这样整个
/// 应用是绿色便携的：复制 exe 目录即可迁移全部数据。
class AppPaths {
  AppPaths._(this.root);

  final Directory root;

  static AppPaths? _instance;

  static AppPaths get instance {
    final value = _instance;
    if (value == null) {
      throw StateError('AppPaths 尚未初始化');
    }
    return value;
  }

  /// 依据可执行文件位置初始化。测试中可传入自定义根目录。
  static AppPaths initialize({Directory? dataDirOverride}) {
    final root =
        dataDirOverride ??
        Directory(p.join(_executableDirectory().path, 'LearnGraphData'));
    if (!root.existsSync()) {
      root.createSync(recursive: true);
    }
    // 先验证写入能力；现有但只读的目录也应在启动时给出清晰错误。
    final probe = File(p.join(root.path, '.write-probe-${pid}'));
    probe.writeAsStringSync('LearnGraph', flush: true);
    probe.deleteSync();
    final paths = AppPaths._(root);
    _instance = paths;
    return paths;
  }

  static Directory _executableDirectory() {
    final exe = Platform.resolvedExecutable;
    final dir = File(exe).parent;
    // 调试期 resolvedExecutable 指向 build 目录内的 exe，同样可用。
    return dir;
  }

  File file(String name) => File(p.join(root.path, name));

  Directory dir(String name) {
    final d = Directory(p.join(root.path, name));
    if (!d.existsSync()) {
      d.createSync(recursive: true);
    }
    return d;
  }

  File get settingsFile => file('settings.json');
  File get databaseFile => file('learngraph.json');
  File get logFile => file('learngraph.log');

  Directory get attachmentsDir => dir('attachments');
  Directory get exportsDir => dir('exports');
  Directory get cacheDir => dir('cache');

  /// 显示给用户的路径说明，用于设置页与错误提示。
  String get displayPath => root.path;
}
