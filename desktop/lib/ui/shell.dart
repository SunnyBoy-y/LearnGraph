import 'package:material_ui/material_ui.dart';

import '../core/app_state.dart';
import 'pages/chat_page.dart';
import 'pages/dashboard_page.dart';
import 'pages/goals_page.dart';
import 'pages/graph_page.dart';
import 'pages/memory_page.dart';
import 'pages/practice_page.dart';
import 'pages/reflections_page.dart';
import 'pages/resources_page.dart';
import 'pages/settings_page.dart';
import 'theme.dart';

class LearnGraphApp extends StatefulWidget {
  const LearnGraphApp({super.key, required this.state});

  final AppState state;

  @override
  State<LearnGraphApp> createState() => _LearnGraphAppState();
}

class _LearnGraphAppState extends State<LearnGraphApp> {
  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.state,
      builder: (context, _) {
        return MaterialApp(
          title: 'LearnGraph',
          debugShowCheckedModeBanner: false,
          locale: const Locale('zh', 'CN'),
          supportedLocales: const [Locale('zh', 'CN')],
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          theme: AppTheme.build(Brightness.light),
          darkTheme: AppTheme.build(Brightness.dark),
          themeMode: widget.state.themeMode,
          home: HomeShell(state: widget.state),
        );
      },
    );
  }
}

/// 主框架：左侧导航 + 右侧内容区，纯 Flutter 渲染，无任何内嵌浏览器。
class HomeShell extends StatefulWidget {
  const HomeShell({super.key, required this.state});

  final AppState state;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  late final List<_NavItem> _items = [
    _NavItem(
      '概览',
      Icons.dashboard_outlined,
      Icons.dashboard,
      (s) => DashboardPage(state: s),
    ),
    _NavItem('知识图谱', Icons.hub_outlined, Icons.hub, (s) => GraphPage(state: s)),
    _NavItem(
      '学习对话',
      Icons.forum_outlined,
      Icons.forum,
      (s) => ChatPage(state: s),
    ),
    _NavItem(
      '练习',
      Icons.quiz_outlined,
      Icons.quiz,
      (s) => PracticePage(state: s),
    ),
    _NavItem(
      '资料库',
      Icons.folder_outlined,
      Icons.folder,
      (s) => ResourcesPage(state: s),
    ),
    _NavItem(
      '记忆',
      Icons.psychology_outlined,
      Icons.psychology,
      (s) => MemoryPage(state: s),
    ),
    _NavItem(
      '反思',
      Icons.edit_note_outlined,
      Icons.edit_note,
      (s) => ReflectionsPage(state: s),
    ),
    _NavItem(
      '目标与日程',
      Icons.flag_outlined,
      Icons.flag,
      (s) => GoalsPage(state: s),
    ),
  ];

  @override
  void initState() {
    super.initState();
    final notice = widget.state.startupNotice;
    if (notice != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(notice)));
        widget.state.startupNotice = null;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = widget.state;
    final compact = MediaQuery.sizeOf(context).width < 980;
    final index = state.pageIndex;
    final isSettings = index == _items.length;
    final pages = [
      for (final item in _items) item.builder(state),
      SettingsPage(state: state),
    ];

    return Scaffold(
      body: Row(
        children: [
          _NavigationRail(
            items: _items,
            selectedIndex: isSettings ? _items.length : index,
            compact: compact,
            onSelect: (i) => state.setPage(i),
            dataPath: state.paths.displayPath,
          ),
          const VerticalDivider(width: 1),
          Expanded(
            child: KeyedSubtree(
              key: ValueKey('data-${state.dataRevision}'),
              child: IndexedStack(index: index, children: pages),
            ),
          ),
        ],
      ),
    );
  }
}

class _NavItem {
  _NavItem(this.label, this.icon, this.activeIcon, this.builder);

  final String label;
  final IconData icon;
  final IconData activeIcon;
  final Widget Function(AppState) builder;
}

class _NavigationRail extends StatelessWidget {
  const _NavigationRail({
    required this.items,
    required this.selectedIndex,
    required this.compact,
    required this.onSelect,
    required this.dataPath,
  });

  final List<_NavItem> items;
  final int selectedIndex;
  final bool compact;
  final ValueChanged<int> onSelect;
  final String dataPath;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final width = compact ? 76.0 : 210.0;
    return Container(
      width: width,
      color: theme.colorScheme.surfaceContainerLow,
      child: Column(
        children: [
          Padding(
            padding: EdgeInsets.symmetric(
              horizontal: compact ? 12 : 18,
              vertical: 18,
            ),
            child: Row(
              children: [
                Icon(
                  Icons.account_tree,
                  color: theme.colorScheme.primary,
                  size: 26,
                ),
                if (!compact) ...[
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'LearnGraph',
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const Divider(),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 8),
              children: [
                for (var i = 0; i < items.length; i++)
                  _NavTile(
                    item: items[i],
                    selected: selectedIndex == i,
                    compact: compact,
                    onTap: () => onSelect(i),
                  ),
              ],
            ),
          ),
          const Divider(),
          _NavTile(
            item: _NavItem(
              '设置',
              Icons.settings_outlined,
              Icons.settings,
              (s) => const SizedBox(),
            ),
            selected: selectedIndex == items.length,
            compact: compact,
            onTap: () => onSelect(items.length),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 12),
            child: compact
                ? Tooltip(
                    message: '数据目录：$dataPath',
                    child: Icon(
                      Icons.folder_open,
                      size: 16,
                      color: theme.colorScheme.outline,
                    ),
                  )
                : Text(
                    '数据目录：$dataPath',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: theme.colorScheme.outline,
                    ),
                  ),
          ),
        ],
      ),
    );
  }
}

class _NavTile extends StatelessWidget {
  const _NavTile({
    required this.item,
    required this.selected,
    required this.compact,
    required this.onTap,
  });

  final _NavItem item;
  final bool selected;
  final bool compact;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final bg = selected
        ? theme.colorScheme.primaryContainer
        : Colors.transparent;
    final fg = selected
        ? theme.colorScheme.onPrimaryContainer
        : theme.colorScheme.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Material(
        color: bg,
        borderRadius: BorderRadius.circular(8),
        child: InkWell(
          key: ValueKey('nav-${item.label}'),
          borderRadius: BorderRadius.circular(8),
          onTap: onTap,
          child: Semantics(
            label: item.label,
            selected: selected,
            button: true,
            child: Tooltip(
              message: item.label,
              child: Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: compact ? 10 : 12,
                  vertical: 11,
                ),
                child: Row(
                  mainAxisAlignment: compact
                      ? MainAxisAlignment.center
                      : MainAxisAlignment.start,
                  children: [
                    Icon(
                      selected ? item.activeIcon : item.icon,
                      size: 20,
                      color: fg,
                    ),
                    if (!compact) ...[
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          item.label,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: fg,
                            fontWeight: selected
                                ? FontWeight.w600
                                : FontWeight.w400,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
