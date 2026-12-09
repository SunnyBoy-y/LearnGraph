import 'package:material_ui/material_ui.dart';

import '../../core/ai_client.dart';
import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 反思页：记录学习收获，可让模型给出追问与改进建议。
class ReflectionsPage extends StatefulWidget {
  const ReflectionsPage({super.key, required this.state});

  final AppState state;

  @override
  State<ReflectionsPage> createState() => _ReflectionsPageState();
}

class _ReflectionsPageState extends State<ReflectionsPage> {
  final _title = TextEditingController();
  final _content = TextEditingController();
  bool _thinking = false;
  String? _suggestion;
  String? _error;
  String? _nodeId;

  AppState get state => widget.state;

  @override
  void dispose() {
    _title.dispose();
    _content.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final graph = state.activeGraph;
    final nodes = graph?.nodes ?? const <GraphNode>[];

    return Scaffold(
      appBar: AppBar(title: const Text('反思')),
      body: Row(
        children: [
          Expanded(
            flex: 3,
            child: ListView(
              padding: const EdgeInsets.all(20),
              children: [
                SectionHeader(title: '写一个新反思', subtitle: '记录今天真正搞懂了什么、卡在哪里。'),
                const SizedBox(height: 14),
                TextField(
                  controller: _title,
                  decoration: const InputDecoration(
                    labelText: '标题',
                    hintText: '例如：终于分清秩与零空间',
                  ),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _content,
                  minLines: 8,
                  maxLines: 16,
                  decoration: const InputDecoration(
                    labelText: '正文',
                    hintText: '用自己的话复述一遍；写下仍然模糊的点。',
                    alignLabelWithHint: true,
                  ),
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    if (nodes.isNotEmpty)
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          initialValue: nodes.any((node) => node.id == _nodeId)
                              ? _nodeId
                              : null,
                          isExpanded: true,
                          decoration: const InputDecoration(
                            labelText: '关联知识点（可选）',
                          ),
                          items: [
                            const DropdownMenuItem(
                              value: null,
                              child: Text('不关联'),
                            ),
                            for (final n in nodes)
                              DropdownMenuItem(
                                value: n.id,
                                child: Text(n.title),
                              ),
                          ],
                          onChanged: (v) => setState(() => _nodeId = v),
                        ),
                      ),
                    const SizedBox(width: 12),
                    FilledButton.icon(
                      onPressed: _save,
                      icon: const Icon(Icons.save_outlined, size: 18),
                      label: const Text('保存'),
                    ),
                    const SizedBox(width: 8),
                    OutlinedButton.icon(
                      onPressed: _thinking ? null : _askForFeedback,
                      icon: _thinking
                          ? const SizedBox(
                              width: 13,
                              height: 13,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.auto_awesome, size: 17),
                      label: Text(_thinking ? '思考中…' : '让 AI 追问'),
                    ),
                  ],
                ),
                if (_error != null) ...[
                  const SizedBox(height: 10),
                  Text(
                    _error!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                ],
                if (_suggestion != null) ...[
                  const SizedBox(height: 14),
                  Card(
                    color: Theme.of(context).colorScheme.primaryContainer,
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              const Icon(Icons.auto_awesome, size: 16),
                              const SizedBox(width: 8),
                              const Text(
                                'AI 追问与建议',
                                style: TextStyle(fontWeight: FontWeight.w600),
                              ),
                              const Spacer(),
                              IconButton(
                                icon: const Icon(Icons.close, size: 15),
                                onPressed: () =>
                                    setState(() => _suggestion = null),
                              ),
                            ],
                          ),
                          const SizedBox(height: 6),
                          SelectableText(_suggestion!),
                        ],
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const VerticalDivider(width: 1),
          SizedBox(
            width: MediaQuery.sizeOf(context).width < 1100 ? 260 : 340,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
                  child: SectionHeader(
                    title: '历史反思',
                    subtitle: '${store.reflections.length} 条',
                  ),
                ),
                Expanded(
                  child: store.reflections.isEmpty
                      ? const Center(
                          child: Text(
                            '还没有反思记录',
                            style: TextStyle(fontSize: 12),
                          ),
                        )
                      : ListView.builder(
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                          itemCount: store.reflections.length,
                          itemBuilder: (context, i) {
                            final r = store.reflections[i];
                            return Card(
                              margin: const EdgeInsets.only(bottom: 8),
                              child: InkWell(
                                borderRadius: BorderRadius.circular(12),
                                onTap: () => setState(() {
                                  _title.text = r.title;
                                  _content.text = r.content;
                                  _nodeId = r.linkedNodeId;
                                  _suggestion = null;
                                }),
                                child: Padding(
                                  padding: const EdgeInsets.fromLTRB(
                                    14,
                                    12,
                                    6,
                                    12,
                                  ),
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        r.title,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w600,
                                        ),
                                      ),
                                      const SizedBox(height: 4),
                                      Text(
                                        r.content,
                                        maxLines: 3,
                                        overflow: TextOverflow.ellipsis,
                                        style: Theme.of(context)
                                            .textTheme
                                            .bodySmall,
                                      ),
                                      const SizedBox(height: 6),
                                      Row(
                                        children: [
                                          Text(
                                            '${r.createdAt.month}/${r.createdAt.day}',
                                            style: Theme.of(context)
                                                .textTheme
                                                .labelSmall
                                                ?.copyWith(
                                                  color: Theme.of(context)
                                                      .colorScheme
                                                      .outline,
                                                ),
                                          ),
                                          const Spacer(),
                                          IconButton(
                                            icon: const Icon(
                                              Icons.delete_outline,
                                              size: 16,
                                            ),
                                            onPressed: () {
                                              store.deleteReflection(r.id);
                                              setState(() {});
                                            },
                                          ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            );
                          },
                        ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  void _save() {
    final content = _content.text.trim();
    if (content.isEmpty) {
      setState(() => _error = '正文不能为空。');
      return;
    }
    final title = _title.text.trim().isEmpty
        ? '${DateTime.now().month}月${DateTime.now().day}日反思'
        : _title.text.trim();
    state.store.addReflection(title, content, linkedNodeId: _nodeId);
    _title.clear();
    _content.clear();
    setState(() {
      _error = null;
      _suggestion = null;
    });
  }

  Future<void> _askForFeedback() async {
    if (!state.settings.hasModelConfig) {
      setState(() => _error = '请先在设置中配置模型服务。');
      return;
    }
    final content = _content.text.trim();
    if (content.isEmpty) {
      setState(() => _error = '先写下你的反思内容。');
      return;
    }
    setState(() {
      _thinking = true;
      _error = null;
    });
    final buffer = StringBuffer();
    try {
      await state.ai.streamChat(
        messages: [
          const ChatTurn('system', '你是学习教练，用简体中文提出具体、可执行的追问与建议，不说空话。'),
          ChatTurn(
            'user',
            '这是我的学习反思：\n$content\n\n请给出：1 个能检验我是否真正理解的追问；1 个可以立刻做的练习；指出一处可能的误解。',
          ),
        ],
        onDelta: (d) => buffer.write(d),
      );
      if (mounted) setState(() => _suggestion = buffer.toString().trim());
    } on ChatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _thinking = false);
    }
  }
}
