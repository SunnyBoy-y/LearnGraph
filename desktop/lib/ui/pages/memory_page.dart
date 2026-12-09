import 'package:material_ui/material_ui.dart';

import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 记忆页：管理对话与手动沉淀的长期记忆，支持检索与删除。
class MemoryPage extends StatefulWidget {
  const MemoryPage({super.key, required this.state});

  final AppState state;

  @override
  State<MemoryPage> createState() => _MemoryPageState();
}

class _MemoryPageState extends State<MemoryPage> {
  final _search = TextEditingController();
  final _draft = TextEditingController();
  final _tags = TextEditingController();

  AppState get state => widget.state;

  @override
  void dispose() {
    _search.dispose();
    _draft.dispose();
    _tags.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final keyword = _search.text.trim();
    final list = keyword.isEmpty
        ? store.memories
        : store.searchMemories(keyword, limit: 200);

    return Scaffold(
      appBar: AppBar(title: const Text('记忆')),
      body: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SectionHeader(
              title: '长期记忆',
              subtitle: '共 ${store.memories.length} 条。对话时按关键词自动检索并带入上下文。',
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    TextField(
                      controller: _draft,
                      minLines: 2,
                      maxLines: 5,
                      decoration: const InputDecoration(
                        labelText: '新增记忆',
                        hintText: '例如：我在学线性代数，容易混淆秩与零空间，习惯用二维例子理解。',
                        alignLabelWithHint: true,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            controller: _tags,
                            decoration: const InputDecoration(
                              labelText: '标签（逗号分隔）',
                              hintText: '线性代数, 易错点',
                            ),
                          ),
                        ),
                        const SizedBox(width: 12),
                        FilledButton.icon(
                          onPressed: _add,
                          icon: const Icon(Icons.add, size: 18),
                          label: const Text('保存记忆'),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 16),
            TextField(
              controller: _search,
              onChanged: (_) => setState(() {}),
              decoration: const InputDecoration(
                hintText: '检索记忆',
                prefixIcon: Icon(Icons.search, size: 18),
                isDense: true,
              ),
            ),
            const SizedBox(height: 12),
            Expanded(
              child: list.isEmpty
                  ? EmptyState(
                      icon: Icons.psychology_outlined,
                      title: store.memories.isEmpty ? '还没有记忆' : '没有匹配的记忆',
                      hint: '对话中点击「把要点存入记忆」，或在上方手动添加。',
                    )
                  : ListView.separated(
                      itemCount: list.length,
                      separatorBuilder: (_, __) => const SizedBox(height: 10),
                      itemBuilder: (context, i) {
                        final m = list[i];
                        return _MemoryTile(
                          entry: m,
                          onDelete: () {
                            store.deleteMemory(m.id);
                            setState(() {});
                          },
                          onSendToChat: () {
                            final session = state.startSession(
                              title:
                                  '回忆：${m.content.substring(0, m.content.length.clamp(0, 18))}',
                            );
                            state.store.appendMessage(
                              session,
                              ChatMessage(
                                id: newEntityId('msg'),
                                role: MessageRole.user,
                                content: '根据这条记忆展开讲解：${m.content}',
                              ),
                            );
                            state.setPage(2);
                          },
                        );
                      },
                    ),
            ),
          ],
        ),
      ),
    );
  }

  void _add() {
    final content = _draft.text.trim();
    if (content.isEmpty) return;
    final tags = _tags.text
        .split(RegExp(r'[,，]'))
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
    state.store.addMemory(content, source: '手动添加', tags: tags);
    _draft.clear();
    _tags.clear();
    setState(() {});
  }
}

class _MemoryTile extends StatelessWidget {
  const _MemoryTile({
    required this.entry,
    required this.onDelete,
    required this.onSendToChat,
  });

  final MemoryEntry entry;
  final VoidCallback onDelete;
  final VoidCallback onSendToChat;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(
              Icons.lightbulb_outline,
              size: 18,
              color: theme.colorScheme.primary,
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SelectableText(
                    entry.content,
                    style: const TextStyle(height: 1.55),
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 6,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (entry.source.isNotEmpty)
                        Text(
                          entry.source,
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: theme.colorScheme.outline,
                          ),
                        ),
                      const SizedBox(width: 8),
                      for (final tag in entry.tags.take(4))
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: Chip(
                            label: Text(
                              tag,
                              style: const TextStyle(fontSize: 10),
                            ),
                            visualDensity: VisualDensity.compact,
                            materialTapTargetSize:
                                MaterialTapTargetSize.shrinkWrap,
                          ),
                        ),
                    ],
                  ),
                ],
              ),
            ),
            IconButton(
              tooltip: '用它开启对话',
              onPressed: onSendToChat,
              icon: const Icon(Icons.forum_outlined, size: 18),
            ),
            IconButton(
              tooltip: '删除',
              onPressed: onDelete,
              icon: const Icon(Icons.delete_outline, size: 18),
            ),
          ],
        ),
      ),
    );
  }
}
