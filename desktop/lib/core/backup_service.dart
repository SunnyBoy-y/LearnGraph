import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;

import 'app_paths.dart';
import 'local_store.dart';
import 'settings.dart';
import 'workspace_import.dart';

class BackupContents {
  BackupContents(this.data, this.settings, this.attachments, this.warnings);
  final Map<String, dynamic> data;
  final AppSettings? settings;
  final Map<String, List<int>> attachments;
  final List<String> warnings;
}

/// 桌面备份包含正文和原始附件；上游工作区 ZIP 通过独立转换器导入。
class BackupService {
  static const maxBytes = 150 * 1024 * 1024;
  static const maxAttachmentBytes = 100 * 1024 * 1024;

  static File export(AppPaths paths, LocalStore store, AppSettings settings) {
    final attachments = <String, String>{};
    var total = 0;
    for (final entry in paths.attachmentsDir.listSync(followLinks: false)) {
      if (entry is! File) continue;
      total += entry.lengthSync();
      if (total > maxAttachmentBytes) {
        throw const FormatException('附件超过 100 MiB，请直接备份整个 LearnGraphData 目录。');
      }
      attachments[p.basename(entry.path)] = base64Encode(
        entry.readAsBytesSync(),
      );
    }
    final payload = {
      'app': 'LearnGraph Desktop',
      'version': 1,
      'exportedAt': DateTime.now().toIso8601String(),
      'settings': settings.copyWith(apiKey: '').toJson(),
      'data': store.toJson(),
      'attachments': attachments,
    };
    final stamp = DateTime.now().microsecondsSinceEpoch;
    final file = File(
      p.join(paths.exportsDir.path, 'learngraph-backup-$stamp.json'),
    );
    final temp = File('${file.path}.tmp');
    final encoded = const JsonEncoder.withIndent('  ').convert(payload);
    if (utf8.encode(encoded).length > maxBytes) {
      throw const FormatException(
        '备份正文和附件合计超过 150 MiB，请直接备份整个 LearnGraphData 目录。',
      );
    }
    try {
      temp.writeAsStringSync(encoded, flush: true);
      temp.renameSync(file.path);
    } finally {
      if (temp.existsSync()) temp.deleteSync();
    }
    return file;
  }

  static BackupContents read(File file) {
    final workspaceZip = p.extension(file.path).toLowerCase() == '.zip';
    final limit = workspaceZip ? WorkspaceImporter.maxInputBytes : maxBytes;
    if (file.lengthSync() > limit) {
      throw FormatException(
        workspaceZip ? '工作区 ZIP 超过 256 MiB。' : '导入包超过 150 MiB。',
      );
    }
    if (workspaceZip) {
      final result = WorkspaceImporter.decode(file.readAsBytesSync());
      return BackupContents(result.data, null, {}, result.warnings);
    }
    final decoded = jsonDecode(file.readAsStringSync());
    if (decoded is! Map<String, dynamic>)
      throw const FormatException('备份根节点应为对象。');
    if (decoded['app'] != 'LearnGraph Desktop' ||
        decoded['version'] != 1 ||
        decoded['data'] is! Map<String, dynamic>) {
      throw const FormatException('请选择 LearnGraph Desktop v1 备份或上游工作区导出 ZIP。');
    }
    final data = decoded['data'] as Map<String, dynamic>;
    LocalStore.validateJson(data);
    AppSettings? settings;
    if (decoded['settings'] != null) {
      if (decoded['settings'] is! Map<String, dynamic>)
        throw const FormatException('配置格式错误。');
      settings = AppSettings.fromJson(decoded['settings']);
    }
    final attachments = <String, List<int>>{};
    final raw = decoded['attachments'];
    if (raw != null && raw is! Map<String, dynamic>)
      throw const FormatException('附件格式错误。');
    var total = 0;
    for (final entry in (raw as Map<String, dynamic>? ?? {}).entries) {
      final name = entry.key;
      if (name.isEmpty ||
          name == '.' ||
          name == '..' ||
          name.contains(RegExp(r'[\\/:*?"<>|\x00-\x1f]')) ||
          RegExp(
            r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)',
            caseSensitive: false,
          ).hasMatch(name) ||
          name.endsWith('.') ||
          name.endsWith(' ')) {
        throw const FormatException('附件名称含路径或无效字符。');
      }
      if (entry.value is! String) throw const FormatException('附件内容应为 base64。');
      final bytes = base64Decode(entry.value);
      total += bytes.length;
      if (total > maxAttachmentBytes)
        throw const FormatException('附件总量超过 100 MiB。');
      attachments[name] = bytes;
    }
    return BackupContents(data, settings, attachments, [
      '已恢复桌面备份；API Key 请在设置中重新填写。',
    ]);
  }
}
