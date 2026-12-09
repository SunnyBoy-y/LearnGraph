import 'dart:convert';
import 'dart:io';

import 'app_paths.dart';

/// 本地应用配置：模型服务、界面偏好与运行开关。
///
/// 全部存放在 exe 目录下的 `LearnGraphData/settings.json`，不依赖系统凭据库。
class AppSettings {
  const AppSettings({
    this.baseUrl = 'http://127.0.0.1:11434/v1',
    this.apiKey = '',
    this.model = 'qwen2.5:7b',
    this.themeMode = 'system',
    this.embeddingModel = '',
    this.requestTimeoutSeconds = 120,
    this.streamResponses = true,
    this.dailyGoalMinutes = 30,
    this.displayName = '学习者',
  });

  final String baseUrl;
  final String apiKey;
  final String model;
  final String themeMode;
  final String embeddingModel;
  final int requestTimeoutSeconds;
  final bool streamResponses;
  final int dailyGoalMinutes;
  final String displayName;

  bool get hasModelConfig {
    final uri = Uri.tryParse(baseUrl.trim());
    return uri != null &&
        (uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty &&
        uri.userInfo.isEmpty &&
        !uri.hasQuery &&
        !uri.hasFragment &&
        model.trim().isNotEmpty;
  }

  /// 该服务是否为本机回环地址，用于界面提示“本地模型”。
  bool get isLocalEndpoint {
    final uri = Uri.tryParse(baseUrl.trim());
    if (uri == null) return false;
    final host = uri.host.toLowerCase();
    return host == '127.0.0.1' || host == 'localhost' || host == '::1';
  }

  AppSettings copyWith({
    String? baseUrl,
    String? apiKey,
    String? model,
    String? themeMode,
    String? embeddingModel,
    int? requestTimeoutSeconds,
    bool? streamResponses,
    int? dailyGoalMinutes,
    String? displayName,
  }) {
    return AppSettings(
      baseUrl: baseUrl ?? this.baseUrl,
      apiKey: apiKey ?? this.apiKey,
      model: model ?? this.model,
      themeMode: themeMode ?? this.themeMode,
      embeddingModel: embeddingModel ?? this.embeddingModel,
      requestTimeoutSeconds:
          requestTimeoutSeconds ?? this.requestTimeoutSeconds,
      streamResponses: streamResponses ?? this.streamResponses,
      dailyGoalMinutes: dailyGoalMinutes ?? this.dailyGoalMinutes,
      displayName: displayName ?? this.displayName,
    );
  }

  Map<String, dynamic> toJson() => {
    'baseUrl': baseUrl,
    'apiKey': apiKey,
    'model': model,
    'themeMode': themeMode,
    'embeddingModel': embeddingModel,
    'requestTimeoutSeconds': requestTimeoutSeconds,
    'streamResponses': streamResponses,
    'dailyGoalMinutes': dailyGoalMinutes,
    'displayName': displayName,
  };

  factory AppSettings.fromJson(Map<String, dynamic> json) {
    const fallback = AppSettings();
    String stringValue(String key, String fallbackValue) {
      final value = json[key];
      if (!json.containsKey(key)) return fallbackValue;
      if (value is! String) throw FormatException('$key 必须为文本');
      return value;
    }

    int intValue(
      String key,
      int fallbackValue, {
      int min = 1,
      int max = 86400,
    }) {
      final value = json[key];
      if (!json.containsKey(key)) return fallbackValue;
      if (value is! int || value < min || value > max)
        throw FormatException('$key 数值异常');
      return value;
    }

    bool boolValue(String key, bool fallbackValue) {
      final value = json[key];
      if (!json.containsKey(key)) return fallbackValue;
      if (value is! bool) throw FormatException('$key 必须为布尔值');
      return value;
    }

    final baseUrl = stringValue('baseUrl', fallback.baseUrl).trim();
    final model = stringValue('model', fallback.model).trim();
    if (baseUrl.isEmpty || model.isEmpty)
      throw const FormatException('模型地址与名称不能为空');
    final uri = Uri.tryParse(baseUrl);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        uri.hasQuery ||
        uri.hasFragment) {
      throw const FormatException('模型地址必须为 http(s) URL');
    }
    final theme = stringValue('themeMode', fallback.themeMode);
    if (!{'system', 'light', 'dark'}.contains(theme))
      throw const FormatException('主题模式异常');
    return AppSettings(
      baseUrl: baseUrl,
      apiKey: stringValue('apiKey', fallback.apiKey),
      model: model,
      themeMode: theme,
      embeddingModel: stringValue('embeddingModel', fallback.embeddingModel),
      requestTimeoutSeconds: intValue(
        'requestTimeoutSeconds',
        fallback.requestTimeoutSeconds,
      ),
      streamResponses: boolValue('streamResponses', fallback.streamResponses),
      dailyGoalMinutes: intValue(
        'dailyGoalMinutes',
        fallback.dailyGoalMinutes,
        min: 0,
        max: 1440,
      ),
      displayName:
          stringValue('displayName', fallback.displayName).trim().isEmpty
          ? fallback.displayName
          : stringValue('displayName', fallback.displayName).trim(),
    );
  }

  String encode() => const JsonEncoder.withIndent('  ').convert(toJson());

  static AppSettings decode(String text) {
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map<String, dynamic>) {
        return AppSettings.fromJson(decoded);
      }
    } on FormatException {
      // 配置损坏时回退默认值，避免应用无法启动。
    }
    return const AppSettings();
  }
}

/// 配置文件读写。写入使用临时文件 + 重命名，避免中途崩溃产生半截 JSON。
class SettingsStore {
  SettingsStore(this.paths);

  final AppPaths paths;

  AppSettings load() {
    final file = paths.settingsFile;
    if (!file.existsSync()) {
      if (FileSystemEntity.typeSync(file.path) !=
          FileSystemEntityType.notFound) {
        throw FileSystemException('配置路径不是普通文件', file.path);
      }
      return const AppSettings();
    }
    // 读取失败直接向启动界面报告，避免把暂时读不到的配置当作空配置。
    final text = file.readAsStringSync();
    try {
      final decoded = jsonDecode(text);
      if (decoded is! Map<String, dynamic>)
        throw const FormatException('配置根节点必须为对象');
      return AppSettings.fromJson(decoded);
    } on FormatException {
      _preserveCorrupt(file);
      return const AppSettings();
    }
  }

  void _preserveCorrupt(File file) {
    final stamp = DateTime.now().microsecondsSinceEpoch;
    file.renameSync('${file.path}.corrupt-$stamp');
  }

  void save(AppSettings settings) {
    // 保存前验证实例，且在主文件尚未读取过时也先保护已有损坏内容。
    AppSettings.fromJson(settings.toJson());
    final file = paths.settingsFile;
    if (file.existsSync()) {
      final text = file.readAsStringSync();
      try {
        final decoded = jsonDecode(text);
        if (decoded is! Map<String, dynamic>)
          throw const FormatException('配置根节点必须为对象');
        AppSettings.fromJson(decoded);
      } on FormatException {
        _preserveCorrupt(file);
      }
    }
    final temp = File('${file.path}.tmp');
    try {
      temp.writeAsStringSync(settings.encode(), flush: true);
      temp.renameSync(file.path);
    } finally {
      if (temp.existsSync()) temp.deleteSync();
    }
  }
}
