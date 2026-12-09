import '../../core/desktop_bridge.dart';

import 'dart:io';

import 'package:material_ui/material_ui.dart';

import '../../core/ai_client.dart';
import '../../core/app_state.dart';
import '../theme.dart';

/// 设置页：模型服务、界面、数据目录与本地数据管理。
class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key, required this.state});

  final AppState state;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  late final TextEditingController _baseUrl;
  late final TextEditingController _apiKey;
  late final TextEditingController _model;
  late final TextEditingController _name;
  late final TextEditingController _timeout;
  bool _testing = false;
  String? _testResult;
  bool? _testOk;
  List<String> _models = const [];

  AppState get state => widget.state;

  @override
  void initState() {
    super.initState();
    final s = state.settings;
    _baseUrl = TextEditingController(text: s.baseUrl);
    _apiKey = TextEditingController(text: s.apiKey);
    _model = TextEditingController(text: s.model);
    _name = TextEditingController(text: s.displayName);
    _timeout = TextEditingController(text: '${s.requestTimeoutSeconds}');
  }

  @override
  void dispose() {
    _baseUrl.dispose();
    _apiKey.dispose();
    _model.dispose();
    _name.dispose();
    _timeout.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final settings = state.settings;
    final theme = Theme.of(context);

    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          SectionHeader(
            title: '模型服务',
            subtitle: '使用任意 OpenAI 兼容接口，例如本地 Ollama、LM Studio 或私有网关。',
          ),
          const SizedBox(height: 12),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  TextField(
                    controller: _baseUrl,
                    decoration: const InputDecoration(
                      labelText: '服务地址（Base URL）',
                      hintText: 'http://127.0.0.1:11434/v1',
                      helperText: '需要包含 /v1 前缀；程序会请求 <地址>/chat/completions',
                    ),
                    onChanged: (_) => setState(() {}),
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: _model,
                    decoration: const InputDecoration(
                      labelText: '模型名称',
                      hintText: 'qwen2.5:7b',
                    ),
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: _apiKey,
                    obscureText: true,
                    decoration: const InputDecoration(
                      labelText: 'API Key（本地服务可留空）',
                      hintText: 'sk-...',
                    ),
                  ),
                  const SizedBox(height: 14),
                  Row(
                    children: [
                      SizedBox(
                        width: 180,
                        child: TextField(
                          controller: _timeout,
                          keyboardType: TextInputType.number,
                          decoration: const InputDecoration(labelText: '超时（秒）'),
                        ),
                      ),
                      const SizedBox(width: 14),
                      Expanded(
                        child: SwitchListTile(
                          contentPadding: EdgeInsets.zero,
                          title: const Text('流式输出'),
                          subtitle: const Text('逐字显示模型回复'),
                          value: settings.streamResponses,
                          onChanged: (v) => _persist(streamResponses: v),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      FilledButton.icon(
                        onPressed: _testing ? null : _testConnection,
                        icon: _testing
                            ? const SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.wifi_tethering, size: 18),
                        label: Text(_testing ? '测试中…' : '测试连接'),
                      ),
                      const SizedBox(width: 10),
                      FilledButton.tonalIcon(
                        onPressed: _saveModelSettings,
                        icon: const Icon(Icons.save_outlined, size: 18),
                        label: const Text('保存'),
                      ),
                      const SizedBox(width: 12),
                      if (_testResult != null)
                        Expanded(
                          child: Row(
                            children: [
                              Icon(
                                _testOk == true
                                    ? Icons.check_circle
                                    : Icons.error_outline,
                                size: 16,
                                color: _testOk == true
                                    ? theme.colorScheme.primary
                                    : theme.colorScheme.error,
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  _testResult!,
                                  style: const TextStyle(fontSize: 12),
                                ),
                              ),
                            ],
                          ),
                        ),
                    ],
                  ),
                  if (_models.isNotEmpty) ...[
                    const SizedBox(height: 14),
                    Text('可用模型（点击填入）：', style: theme.textTheme.labelMedium),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        for (final m in _models)
                          ActionChip(
                            label: Text(
                              m,
                              style: const TextStyle(fontSize: 11),
                            ),
                            onPressed: () => setState(() => _model.text = m),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 24),
          SectionHeader(title: '个人与界面'),
          const SizedBox(height: 12),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                children: [
                  TextField(
                    controller: _name,
                    decoration: const InputDecoration(labelText: '称呼'),
                    onSubmitted: (v) => _persist(
                      displayName: v.trim().isEmpty ? '学习者' : v.trim(),
                    ),
                  ),
                  const SizedBox(height: 14),
                  Row(
                    children: [
                      const Text('主题'),
                      const SizedBox(width: 16),
                      SegmentedButton<String>(
                        segments: const [
                          ButtonSegment(value: 'system', label: Text('跟随系统')),
                          ButtonSegment(value: 'light', label: Text('浅色')),
                          ButtonSegment(value: 'dark', label: Text('深色')),
                        ],
                        selected: {settings.themeMode},
                        onSelectionChanged: (v) => _persist(themeMode: v.first),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 24),
          SectionHeader(title: '本地数据', subtitle: '所有数据都保存在 exe 同目录下，可直接备份或迁移。'),
          const SizedBox(height: 12),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  _PathRow(label: '数据根目录', value: state.paths.root.path),
                  const SizedBox(height: 10),
                  _PathRow(label: '主数据库', value: state.paths.databaseFile.path),
                  const SizedBox(height: 10),
                  _PathRow(label: '配置文件', value: state.paths.settingsFile.path),
                  const SizedBox(height: 10),
                  _PathRow(label: '临时目录', value: Directory.systemTemp.path),
                  const SizedBox(height: 16),
                  Wrap(
                    spacing: 10,
                    runSpacing: 10,
                    children: [
                      OutlinedButton.icon(
                        onPressed: _exportAll,
                        icon: const Icon(
                          Icons.file_download_outlined,
                          size: 18,
                        ),
                        label: const Text('导出全部数据'),
                      ),
                      OutlinedButton.icon(
                        onPressed: _restoreAll,
                        icon: const Icon(Icons.restore, size: 18),
                        label: const Text('恢复/导入'),
                      ),
                      OutlinedButton.icon(
                        onPressed: _openDataFolder,
                        icon: const Icon(Icons.folder_open, size: 18),
                        label: const Text('打开数据目录'),
                      ),
                      OutlinedButton.icon(
                        onPressed: _resetAll,
                        icon: const Icon(
                          Icons.delete_forever_outlined,
                          size: 18,
                        ),
                        label: const Text('清空本地数据'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  Text(
                    '备份包含附件副本，不导出 API Key；恢复前自动备份当前数据。',
                    style: theme.textTheme.bodySmall,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '当前内容：图谱 ${state.store.graphs.length} 个 · 对话 ${state.store.sessions.length} 个 · '
                    '题目 ${state.store.exercises.length} 道 · 资料 ${state.store.resources.length} 份 · '
                    '记忆 ${state.store.memories.length} 条 · 反思 ${state.store.reflections.length} 条',
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 24),
          SectionHeader(title: '关于'),
          const SizedBox(height: 12),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(
                        Icons.account_tree,
                        color: theme.colorScheme.primary,
                      ),
                      const SizedBox(width: 10),
                      const Text(
                        'LearnGraph Desktop',
                        style: TextStyle(fontWeight: FontWeight.w700),
                      ),
                      const SizedBox(width: 8),
                      Text('v1.0.0', style: theme.textTheme.bodySmall),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Text(
                    '纯 Flutter 原生桌面版：不内嵌浏览器、不依赖远程服务，'
                    '图谱、对话、练习、资料、记忆、反思与目标全部保存在本地。',
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  void _persist({
    String? themeMode,
    bool? streamResponses,
    String? displayName,
  }) {
    state.updateSettings(
      state.settings.copyWith(
        themeMode: themeMode,
        streamResponses: streamResponses,
        displayName: displayName,
      ),
    );
    setState(() {});
  }

  void _saveModelSettings() {
    try {
      final timeout = int.tryParse(_timeout.text.trim()) ?? 120;
      state.updateSettings(
        state.settings.copyWith(
          baseUrl: _baseUrl.text.trim(),
          apiKey: _apiKey.text.trim(),
          model: _model.text.trim(),
          displayName: _name.text.trim().isEmpty ? '学习者' : _name.text.trim(),
          requestTimeoutSeconds: timeout.clamp(10, 600),
        ),
      );
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('设置已保存到本地。')));
      setState(() {});
    } catch (error) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('设置未保存：$error')));
    }
  }

  Future<void> _testConnection() async {
    setState(() {
      _testing = true;
      _testResult = null;
      _models = const [];
    });
    final probe = AiClient(
      state.settings.copyWith(
        baseUrl: _baseUrl.text.trim(),
        apiKey: _apiKey.text.trim(),
        model: _model.text.trim(),
        requestTimeoutSeconds: int.tryParse(_timeout.text.trim()) ?? 120,
      ),
    );
    try {
      final models = await probe.listModels();
      if (!mounted) return;
      setState(() {
        _testOk = true;
        _models = models;
        _testResult = models.isEmpty
            ? '连接成功，但服务未返回模型列表。'
            : '连接成功，发现 ${models.length} 个模型。';
      });
    } on ChatException catch (e) {
      if (!mounted) return;
      setState(() {
        _testOk = false;
        _testResult = e.message;
      });
    } finally {
      probe.dispose();
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _exportAll() async {
    try {
      final target = state.exportBackup();
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('已导出（不含 API Key）：${target.path}')));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('导出失败：$e')));
    }
  }

  Future<void> _restoreAll() async {
    final navigator = Navigator.of(context, rootNavigator: true);
    final appState = state;
    try {
      final path = await DesktopBridge.openFile(backup: true);
      if (path == null || !mounted) return;
      final accepted = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: const Text('恢复备份或导入工作区？'),
          content: SelectableText('将替换当前本地数据，替换前自动备份。导入原包会留存在程序目录。\n\n$path'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, true),
              child: const Text('确认导入'),
            ),
          ],
        ),
      );
      if (accepted != true || !mounted) return;
      final warnings = await appState.restoreBackup(File(path));
      if (!navigator.mounted) return;
      await showDialog<void>(
        context: navigator.context,
        builder: (dialogContext) => AlertDialog(
          title: const Text('导入完成'),
          content: SizedBox(
            width: 560,
            child: SingleChildScrollView(
              child: SelectableText(warnings.join('\n\n')),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: const Text('完成'),
            ),
          ],
        ),
      );
    } catch (error) {
      if (!navigator.mounted) return;
      await showDialog<void>(
        context: navigator.context,
        builder: (dialogContext) => AlertDialog(
          title: const Text('导入失败，现有数据已保留'),
          content: SelectableText('$error'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: const Text('关闭'),
            ),
          ],
        ),
      );
    }
  }

  Future<void> _openDataFolder() async {
    try {
      await Process.run('explorer.exe', [state.paths.root.path]);
    } on ProcessException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('无法打开目录：${e.message}')));
    }
  }

  Future<void> _resetAll() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('清空本地数据？'),
        content: const Text('图谱、对话、练习、资料、记忆、反思与目标都会被删除。建议先导出备份。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(context).colorScheme.error,
            ),
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('确认清空'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    state.ai.cancel();
    state.store.replaceFromJson({
      'version': 1,
      'graphs': [],
      'sessions': [],
      'exercises': [],
      'attempts': [],
      'resources': [],
      'memories': [],
      'reflections': [],
      'goals': [],
      'slots': [],
    });
    state.activeGraphId = null;
    state.activeSessionId = null;
    state.dataRevision++;
    state.notify();
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('本地数据已清空。原附件和备份仍保留于数据目录。')));
  }
}

class _PathRow extends StatelessWidget {
  const _PathRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 88,
          child: Text(
            label,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ),
        Expanded(
          child: SelectableText(
            value,
            style: theme.textTheme.bodySmall?.copyWith(
              fontFamilyFallback: const ['Consolas'],
            ),
          ),
        ),
      ],
    );
  }
}
