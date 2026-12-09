import 'package:material_ui/material_ui.dart';

import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 概览页：把学习状态集中呈现，并提供进入各模块的快捷入口。
class DashboardPage extends StatelessWidget {
  const DashboardPage({super.key, required this.state});

  final AppState state;

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final theme = Theme.of(context);
    final graph = state.activeGraph ?? (store.graphs.isNotEmpty ? store.graphs.first : null);

    return Scaffold(
      appBar: AppBar(title: const Text('概览'), actions: [
        IconButton(
          tooltip: '刷新',
          onPressed: state.notify,
          icon: const Icon(Icons.refresh),
        ),
      ]),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          _Greeting(settings: state.settings, streak: store.streakDays),
          const SizedBox(height: 18),
          Wrap(
            spacing: 14,
            runSpacing: 14,
            children: [
              _StatCard(
                label: '知识点总数',
                value: '${store.totalNodes}',
                icon: Icons.hub,
                footnote: graph == null ? '尚未创建图谱' : '来自 ${store.graphs.length} 个图谱',
              ),
              _StatCard(
                label: '已掌握',
                value: '${store.masteredNodes}',
                icon: Icons.verified,
                footnote: store.totalNodes == 0
                    ? '暂无数据'
                    : '掌握率 ${(store.masteredNodes / store.totalNodes * 100).toStringAsFixed(0)}%',
              ),
              _StatCard(
                label: '练习正确率',
                value: store.attempts.isEmpty ? '—' : '${(store.accuracy * 100).toStringAsFixed(0)}%',
                icon: Icons.insights,
                footnote: '已作答 ${store.attempts.length} 题',
              ),
              _StatCard(
                label: '今日对话',
                value: '${store.todaySessionCount}',
                icon: Icons.forum,
                footnote: '累计 ${store.sessions.length} 个对话',
              ),
            ],
          ),
          const SizedBox(height: 22),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionHeader(
                    title: '继续学习',
                    subtitle: graph == null ? '创建一个图谱开始' : graph.title,
                    trailing: graph != null
                        ? FilledButton.tonalIcon(
                            onPressed: () {
                              state.activeGraphId = graph.id;
                              state.setPage(1);
                            },
                            icon: const Icon(Icons.open_in_new, size: 18),
                            label: const Text('打开图谱'),
                          )
                        : FilledButton.icon(
                            onPressed: () {
                              state.ensureGraph();
                              state.setPage(1);
                            },
                            icon: const Icon(Icons.add, size: 18),
                            label: const Text('创建图谱'),
                          ),
                  ),
                  if (graph != null) ...[
                    const SizedBox(height: 16),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: LinearProgressIndicator(
                        value: graph.masteryRatio,
                        minHeight: 8,
                        backgroundColor: theme.colorScheme.surfaceContainerHighest,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Text(
                      '已掌握 ${graph.masteredCount} / ${graph.nodes.length} 个知识点',
                      style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                    ),
                    if (graph.nodes.isNotEmpty) ...[
                      const SizedBox(height: 16),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (final node in graph.nodes.take(8))
                            ActionChip(
                              label: Text(node.title),
                              avatar: Icon(
                                switch (node.status) {
                                  NodeStatus.mastered => Icons.check_circle,
                                  NodeStatus.learning => Icons.play_circle,
                                  NodeStatus.todo => Icons.radio_button_unchecked,
                                },
                                size: 16,
                              ),
                              onPressed: () {
                                state.activeGraphId = graph.id;
                                state.startSession(
                                  graphId: graph.id,
                                  nodeId: node.id,
                                  title: node.title,
                                );
                                state.setPage(2);
                              },
                            ),
                        ],
                      ),
                    ],
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 22),
          SectionHeader(title: '快捷开始', subtitle: '直接进入常用功能'),
          const SizedBox(height: 12),
          Wrap(
            spacing: 14,
            runSpacing: 14,
            children: [
              _QuickAction(
                icon: Icons.forum,
                title: '问一个问题',
                hint: '带图谱上下文与历史记忆',
                onTap: () {
                  state.startSession(graphId: state.activeGraph?.id);
                  state.setPage(2);
                },
              ),
              _QuickAction(
                icon: Icons.quiz,
                title: '做练习',
                hint: '检验掌握程度',
                onTap: () => state.setPage(3),
              ),
              _QuickAction(
                icon: Icons.folder,
                title: '导入资料',
                hint: '把笔记放进资料库',
                onTap: () => state.setPage(4),
              ),
              _QuickAction(
                icon: Icons.edit_note,
                title: '写反思',
                hint: '沉淀今天的收获',
                onTap: () => state.setPage(6),
              ),
            ],
          ),
          if (state.settings.hasModelConfig == false) ...[
            const SizedBox(height: 22),
            _SetupHint(onTap: () => state.setPage(8)),
          ],
        ],
      ),
    );
  }
}

class _Greeting extends StatelessWidget {
  const _Greeting({required this.settings, required this.streak});

  final dynamic settings;
  final int streak;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final hour = DateTime.now().hour;
    final part = hour < 6 ? '凌晨好' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '$part，${settings.displayName}',
          style: theme.textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 6),
        Text(
          streak > 0 ? '已连续学习 $streak 天，保持节奏。' : '今天开始一个新的学习循环。',
          style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant),
        ),
      ],
    );
  }
}

class _StatCard extends StatelessWidget {
  const _StatCard({
    required this.label,
    required this.value,
    required this.icon,
    required this.footnote,
  });

  final String label;
  final String value;
  final IconData icon;
  final String footnote;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SizedBox(
      width: 220,
      child: Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(icon, size: 18, color: theme.colorScheme.primary),
                  const SizedBox(width: 8),
                  Text(label, style: theme.textTheme.bodySmall),
                ],
              ),
              const SizedBox(height: 12),
              Text(value, style: theme.textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.w700)),
              const SizedBox(height: 4),
              Text(
                footnote,
                style: theme.textTheme.labelSmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _QuickAction extends StatelessWidget {
  const _QuickAction({
    required this.icon,
    required this.title,
    required this.hint,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String hint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SizedBox(
      width: 240,
      child: Card(
        child: InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(
              children: [
                CircleAvatar(
                  radius: 18,
                  backgroundColor: theme.colorScheme.primaryContainer,
                  child: Icon(icon, size: 18, color: theme.colorScheme.onPrimaryContainer),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(title, style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600)),
                      const SizedBox(height: 2),
                      Text(
                        hint,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.labelSmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _SetupHint extends StatelessWidget {
  const _SetupHint({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      color: theme.colorScheme.tertiaryContainer,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          children: [
            Icon(Icons.tips_and_updates, color: theme.colorScheme.onTertiaryContainer),
            const SizedBox(width: 12),
            Expanded(
              child: Text(
                '还没有配置模型服务。配置后即可在桌面端直接与 AI 对话学习。',
                style: TextStyle(color: theme.colorScheme.onTertiaryContainer),
              ),
            ),
            const SizedBox(width: 12),
            FilledButton(onPressed: onTap, child: const Text('去配置')),
          ],
        ),
      ),
    );
  }
}
