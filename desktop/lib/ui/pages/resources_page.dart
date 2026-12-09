import 'dart:convert';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/desktop_bridge.dart';

import '../../core/ai_client.dart';
import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 资料库：导入本地文本与 DOCX，做本地摘要与检索。
class ResourcesPage extends StatefulWidget {
  const ResourcesPage({super.key, required this.state});

  final AppState state;

  @override
  State<ResourcesPage> createState() => _ResourcesPageState();
}

class _ResourcesPageState extends State<ResourcesPage> {
  final _search = TextEditingController();
  String? _selectedId;
  bool _summarizing = false;
  String? _error;

  AppState get state => widget.state;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final keyword = _search.text.trim().toLowerCase();
    final filtered = keyword.isEmpty
        ? store.resources
        : store.resources
              .where(
                (r) =>
                    r.title.toLowerCase().contains(keyword) ||
                    r.content.toLowerCase().contains(keyword) ||
                    r.tags.any((t) => t.toLowerCase().contains(keyword)),
              )
              .toList();
    final selected = _selectedId == null
        ? filtered.firstOrNull
        : store.resources.where((r) => r.id == _selectedId).firstOrNull;

    return Scaffold(
      appBar: AppBar(
        title: const Text('资料库'),
        actions: [
          TextButton.icon(
            onPressed: () => _importFromFile(context),
            icon: const Icon(Icons.upload_file, size: 18),
            label: const Text('导入文件'),
          ),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: () => _createPasted(context),
            icon: const Icon(Icons.note_add_outlined, size: 18),
            label: const Text('粘贴文本'),
          ),
          const SizedBox(width: 12),
        ],
      ),
      body: Row(
        children: [
          SizedBox(
            width: 300,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
                  child: TextField(
                    controller: _search,
                    onChanged: (_) => setState(() {}),
                    decoration: const InputDecoration(
                      hintText: '搜索标题、正文、标签',
                      prefixIcon: Icon(Icons.search, size: 18),
                      isDense: true,
                    ),
                  ),
                ),
                Expanded(
                  child: filtered.isEmpty
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(18),
                            child: Text(
                              store.resources.isEmpty
                                  ? '还没有资料，导入一个文件开始。'
                                  : '没有匹配的资料。',
                              style: const TextStyle(fontSize: 12),
                              textAlign: TextAlign.center,
                            ),
                          ),
                        )
                      : ListView.builder(
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                          itemCount: filtered.length,
                          itemBuilder: (context, i) {
                            final r = filtered[i];
                            final active = selected?.id == r.id;
                            return ListTile(
                              selected: active,
                              selectedTileColor: Theme.of(context)
                                  .colorScheme
                                  .primaryContainer
                                  .withValues(alpha: 0.5),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(8),
                              ),
                              leading: const Icon(
                                Icons.description_outlined,
                                size: 17,
                              ),
                              title: Text(
                                r.title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              subtitle: Text(
                                '${r.content.length} 字 · ${r.createdAt.month}/${r.createdAt.day}',
                              ),
                              onTap: () => setState(() => _selectedId = r.id),
                            );
                          },
                        ),
                ),
              ],
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            child: selected == null
                ? const EmptyState(
                    icon: Icons.folder_open,
                    title: '选择或导入资料',
                    hint: '支持 TXT、Markdown、CSV、JSON、LOG 与 DOCX。PDF 请先转换为文本。',
                  )
                : Column(
                    children: [
                      Padding(
                        padding: const EdgeInsets.fromLTRB(24, 16, 24, 10),
                        child: SectionHeader(
                          title: selected.title,
                          subtitle: selected.fileName.isEmpty
                              ? '${selected.content.length} 字'
                              : '${selected.fileName} · ${selected.content.length} 字',
                          trailing: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              TextButton.icon(
                                onPressed: _summarizing
                                    ? null
                                    : () => _summarize(selected),
                                icon: _summarizing
                                    ? const SizedBox(
                                        width: 13,
                                        height: 13,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                        ),
                                      )
                                    : const Icon(Icons.auto_awesome, size: 17),
                                label: Text(_summarizing ? '总结中…' : 'AI 摘要'),
                              ),
                              IconButton(
                                tooltip: '就这份资料对话',
                                onPressed: () {
                                  final session = state.startSession(
                                    title: selected.title,
                                  );
                                  state.store.appendMessage(
                                    session,
                                    ChatMessage(
                                      id: newEntityId('msg'),
                                      role: MessageRole.user,
                                      content:
                                          '请基于以下资料回答我的后续问题。\n资料标题：${selected.title}\n\n${selected.content}',
                                    ),
                                  );
                                  state.setPage(2);
                                },
                                icon: const Icon(Icons.forum_outlined),
                              ),
                              IconButton(
                                tooltip: '删除',
                                onPressed: () {
                                  state.store.deleteResource(selected.id);
                                  setState(() => _selectedId = null);
                                },
                                icon: const Icon(Icons.delete_outline),
                              ),
                            ],
                          ),
                        ),
                      ),
                      if (_error != null)
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 24),
                          child: Text(
                            _error!,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.error,
                            ),
                          ),
                        ),
                      if (selected.summary.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.fromLTRB(24, 0, 24, 12),
                          child: Card(
                            color: Theme.of(context)
                                .colorScheme
                                .primaryContainer,
                            child: Padding(
                              padding: const EdgeInsets.all(14),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  const Text(
                                    'AI 摘要',
                                    style: TextStyle(
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                  const SizedBox(height: 6),
                                  SelectableText(selected.summary),
                                ],
                              ),
                            ),
                          ),
                        ),
                      const Divider(),
                      Expanded(
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.fromLTRB(24, 16, 24, 28),
                          child: SelectableText(
                            selected.content,
                            style: const TextStyle(height: 1.7),
                          ),
                        ),
                      ),
                    ],
                  ),
          ),
        ],
      ),
    );
  }

  Future<void> _importFromFile(BuildContext context) async {
    final controller = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('导入文件'),
        content: SizedBox(
          width: 520,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('选择本地文本或 DOCX，或粘贴完整文件路径。PDF 请先转换为文本。'),
              const SizedBox(height: 12),
              TextField(
                controller: controller,
                autofocus: true,
                decoration: const InputDecoration(
                  labelText: '文件路径',
                  hintText: r'C:\Users\名字\Documents\笔记.md',
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: () async {
                  final path = await DesktopBridge.openFile();
                  if (path != null) controller.text = path;
                },
                icon: const Icon(Icons.folder_open),
                label: const Text('选择文件'),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('导入'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    final path = controller.text.trim().replaceAll('"', '');
    if (path.isEmpty) return;
    final file = File(path);
    if (!file.existsSync()) {
      setState(() => _error = '文件不存在：$path');
      return;
    }
    try {
      if (file.lengthSync() > 20 * 1024 * 1024)
        throw const FormatException('单个资料上限 20 MiB');
      final bytes = file.readAsBytesSync();
      final text = _extractText(file.path, bytes);
      if (text.trim().isEmpty) throw const FormatException('资料正文为空');
      final name = file.uri.pathSegments.last;
      final resource = LearningResource(
        id: newEntityId('res'),
        title: name,
        content: text,
        fileName: name,
      );
      file.copySync(
        '${state.paths.attachmentsDir.path}${Platform.pathSeparator}${resource.id}_$name',
      );
      state.store.addResource(resource);
      setState(() {
        _selectedId = resource.id;
        _error = null;
      });
    } catch (e) {
      setState(() => _error = '导入失败：$e');
    }
  }

  String _extractText(String path, List<int> bytes) {
    final extension = path.split('.').last.toLowerCase();
    if (extension == 'docx') {
      final archive = ZipDecoder().decodeBytes(bytes);
      final document = archive.findFile('word/document.xml');
      if (document == null) throw const FormatException('DOCX 缺少正文');
      if (document.size > 20 * 1024 * 1024)
        throw const FormatException('DOCX 正文上限 20 MiB');
      final xml = utf8.decode(document.content as List<int>);
      final text = xml
          .replaceAll(RegExp(r'</w:p>'), '\n')
          .replaceAll(RegExp(r'<w:tab\b[^>]*/>'), '\t')
          .replaceAll(RegExp(r'<w:br\b[^>]*/>'), '\n')
          .replaceAll(RegExp(r'<[^>]+>'), '')
          .replaceAll('&lt;', '<')
          .replaceAll('&gt;', '>')
          .replaceAll('&quot;', '"')
          .replaceAll('&apos;', "'")
          .replaceAll('&amp;', '&');
      return text.replaceAll(r'\n', '\n').trim();
    }
    if (!['txt', 'md', 'markdown', 'csv', 'json', 'log'].contains(extension)) {
      throw const FormatException('支持 TXT/MD/CSV/JSON/LOG/DOCX；PDF 请先转换为文本');
    }
    return utf8.decode(bytes).replaceFirst('\uFEFF', '');
  }

  Future<void> _createPasted(BuildContext context) async {
    final title = TextEditingController();
    final body = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('粘贴文本'),
        content: SizedBox(
          width: 560,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: title,
                  autofocus: true,
                  decoration: const InputDecoration(labelText: '标题'),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: body,
                  minLines: 4,
                  maxLines: 10,
                  decoration: const InputDecoration(
                    labelText: '正文',
                    alignLabelWithHint: true,
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('保存'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    if (body.text.trim().isEmpty) return;
    final resource = LearningResource(
      id: newEntityId('res'),
      title: title.text.trim().isEmpty ? '未命名笔记' : title.text.trim(),
      content: body.text,
    );
    state.store.addResource(resource);
    setState(() => _selectedId = resource.id);
  }

  Future<void> _summarize(LearningResource resource) async {
    if (!state.settings.hasModelConfig) {
      setState(() => _error = '请先在设置中配置模型服务。');
      return;
    }
    setState(() {
      _summarizing = true;
      _error = null;
    });
    final buffer = StringBuffer();
    try {
      final excerpt = resource.content.length > 6000
          ? resource.content.substring(0, 6000)
          : resource.content;
      await state.ai.streamChat(
        messages: [
          const ChatTurn('system', '你是学习资料助手，用简体中文输出结构化的要点摘要。'),
          ChatTurn(
            'user',
            '请把下面资料总结为 5 条以内的要点，每条一行，并在最后给出一句「适合怎么练」。\n\n$excerpt',
          ),
        ],
        onDelta: (d) => buffer.write(d),
      );
      if (!mounted || !state.store.resources.contains(resource)) return;
      resource.summary = buffer.toString().trim();
      state.store.save();
      setState(() {});
    } on ChatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _summarizing = false);
    }
  }
}
