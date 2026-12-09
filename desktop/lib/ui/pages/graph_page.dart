import 'dart:convert';
import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../../core/ai_client.dart';

import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 知识图谱页。
///
/// 左侧为图谱列表，右侧为可视化画布。画布使用 CustomPainter 直接绘制节点与
/// 连线，支持拖拽移动、点击切换掌握状态、双击进入对话，全部为 Flutter 原生渲染。
class GraphPage extends StatefulWidget {
  const GraphPage({super.key, required this.state});

  final AppState state;

  @override
  State<GraphPage> createState() => _GraphPageState();
}

class _GraphPageState extends State<GraphPage> {
  String? _draggingNodeId;
  Offset? _dragOffset;
  String? _selectedNodeId;
  bool _generating = false;
  String? _generationError;

  AppState get state => widget.state;

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    if (store.graphs.isEmpty) {
      return Scaffold(
        appBar: AppBar(title: const Text('知识图谱')),
        body: EmptyState(
          icon: Icons.hub_outlined,
          title: '还没有图谱',
          hint: '图谱把学习目标拆成可管理的知识点，并记录每个点的掌握程度。',
          action: FilledButton.icon(
            onPressed: () {
              state.ensureGraph();
              setState(() {});
            },
            icon: const Icon(Icons.add),
            label: const Text('创建第一个图谱'),
          ),
        ),
      );
    }

    final graph = state.activeGraph ?? store.graphs.first;
    state.activeGraphId = graph.id;
    final selected = graph.nodes
        .where((n) => n.id == _selectedNodeId)
        .firstOrNull;

    return Scaffold(
      appBar: AppBar(
        title: const Text('知识图谱'),
        actions: [
          TextButton.icon(
            onPressed: _generating ? null : () => _generateGraph(context),
            icon: _generating
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.auto_awesome, size: 18),
            label: Text(_generating ? '生成中…' : 'AI 生成图谱'),
          ),
          TextButton.icon(
            onPressed: () => _createGraph(context),
            icon: const Icon(Icons.add, size: 18),
            label: const Text('新建图谱'),
          ),
          const SizedBox(width: 8),
          IconButton(
            tooltip: '删除当前图谱',
            onPressed: () => _deleteGraph(context, graph),
            icon: const Icon(Icons.delete_outline),
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: Row(
        children: [
          SizedBox(
            width: 220,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
                  child: SectionHeader(
                    title: '图谱',
                    subtitle: '${store.graphs.length} 个',
                  ),
                ),
                Expanded(
                  child: ListView.builder(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    itemCount: store.graphs.length,
                    itemBuilder: (context, i) {
                      final g = store.graphs[i];
                      final active = g.id == graph.id;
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
                          Icons.account_tree_outlined,
                          size: 18,
                        ),
                        title: Text(
                          g.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        subtitle: Text(
                          '${g.nodes.length} 点 · ${g.masteredCount} 已掌握',
                        ),
                        onTap: () => setState(() {
                          state.activeGraphId = g.id;
                          _selectedNodeId = null;
                        }),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            child: Column(
              children: [
                if (_generationError != null)
                  Padding(
                    padding: const EdgeInsets.all(12),
                    child: Text(
                      _generationError!,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 14, 18, 10),
                  child: SectionHeader(
                    title: graph.title,
                    subtitle: graph.description.isEmpty
                        ? '共 ${graph.nodes.length} 个知识点 · 拖动画布平移，长按拖动节点'
                        : graph.description,
                    trailing: FilledButton.tonalIcon(
                      onPressed: () => _addNode(context, graph),
                      icon: const Icon(Icons.add, size: 18),
                      label: const Text('添加知识点'),
                    ),
                  ),
                ),
                Expanded(
                  child: LayoutBuilder(
                    builder: (context, constraints) {
                      final canvasWidth = math.max(
                        constraints.maxWidth,
                        graph.nodes.fold(
                          800.0,
                          (value, node) => math.max(value, node.x + 100),
                        ),
                      );
                      final canvasHeight = math.max(
                        constraints.maxHeight,
                        graph.nodes.fold(
                          500.0,
                          (value, node) => math.max(value, node.y + 100),
                        ),
                      );
                      return InteractiveViewer(
                        constrained: false,
                        minScale: 0.35,
                        maxScale: 2.5,
                        child: SizedBox(
                          width: canvasWidth,
                          height: canvasHeight,
                          child: GestureDetector(
                            key: const ValueKey('graph-canvas'),
                            behavior: HitTestBehavior.opaque,
                            onLongPressStart: (details) {
                              final hit = _hitTest(
                                graph,
                                details.localPosition,
                              );
                              if (hit != null) {
                                setState(() {
                                  _draggingNodeId = hit.id;
                                  _dragOffset = Offset(
                                    hit.x - details.localPosition.dx,
                                    hit.y - details.localPosition.dy,
                                  );
                                  _selectedNodeId = hit.id;
                                });
                              }
                            },
                            onLongPressMoveUpdate: (details) {
                              if (_draggingNodeId == null ||
                                  _dragOffset == null)
                                return;
                              final node = graph.nodes
                                  .where((n) => n.id == _draggingNodeId)
                                  .firstOrNull;
                              if (node == null) return;
                              setState(() {
                                node.x =
                                    (details.localPosition.dx + _dragOffset!.dx)
                                        .clamp(60.0, canvasWidth - 60);
                                node.y =
                                    (details.localPosition.dy + _dragOffset!.dy)
                                        .clamp(40.0, canvasHeight - 40);
                              });
                            },
                            onLongPressEnd: (_) {
                              if (_draggingNodeId != null) {
                                _draggingNodeId = null;
                                _dragOffset = null;
                                state.store.save();
                              }
                            },
                            onTapUp: (details) {
                              final hit = _hitTest(
                                graph,
                                details.localPosition,
                              );
                              if (hit == null) {
                                setState(() => _selectedNodeId = null);
                                return;
                              }
                              setState(() => _selectedNodeId = hit.id);
                            },
                            onDoubleTapDown: (details) {
                              final hit = _hitTest(
                                graph,
                                details.localPosition,
                              );
                              if (hit != null) _openChatForNode(graph, hit);
                            },
                            child: ClipRect(
                              child: CustomPaint(
                                painter: _GraphPainter(
                                  graph: graph,
                                  selectedId: _selectedNodeId,
                                  scheme: Theme.of(context).colorScheme,
                                  textStyle: Theme.of(context)
                                      .textTheme
                                      .labelMedium!,
                                ),
                                size: Size.infinite,
                              ),
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
                if (selected != null)
                  _NodeInspector(
                    graph: graph,
                    node: selected,
                    onCycle: () {
                      state.store.cycleNodeStatus(graph, selected.id);
                      setState(() {});
                    },
                    onChat: () => _openChatForNode(graph, selected),
                    onLink: () => _linkDialog(context, graph, selected),
                    onDelete: () {
                      graph.nodes.removeWhere((n) => n.id == selected.id);
                      graph.edges.removeWhere(
                        (e) => e.from == selected.id || e.to == selected.id,
                      );
                      state.store.save();
                      setState(() => _selectedNodeId = null);
                    },
                    onRename: () => _renameNode(context, graph, selected),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  GraphNode? _hitTest(KnowledgeGraph graph, Offset point) {
    for (final node in graph.nodes.reversed) {
      final center = Offset(node.x, node.y);
      if ((point - center).distance <= _GraphPainter.nodeRadius + 6) {
        return node;
      }
    }
    return null;
  }

  Future<void> _generateGraph(BuildContext context) async {
    final topic = TextEditingController();
    final accepted = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('AI 生成图谱'),
        content: SizedBox(
          width: 440,
          child: TextField(
            controller: topic,
            autofocus: true,
            decoration: const InputDecoration(labelText: '学习主题'),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('生成'),
          ),
        ],
      ),
    );
    if (!mounted || accepted != true || topic.text.trim().isEmpty) return;
    final prompt = topic.text.trim();
    setState(() {
      _generating = true;
      _generationError = null;
    });
    try {
      final reply = await state.ai.streamChat(
        messages: [
          const ChatTurn(
            'system',
            '你是学习图谱设计师。只输出 JSON：{"title":"图谱名","nodes":[{"id":"n1","title":"知识点","summary":"说明"}],"edges":[{"from":"n1","to":"n2","label":"关系"}]}。节点 2 至 20 个，id 唯一，边只能引用存在的节点。',
          ),
          ChatTurn('user', '为这个主题建立由浅入深的学习图谱：$prompt'),
        ],
        onDelta: (_) {},
      );
      if (!mounted) return;
      // 先完整验证，再一次性写入；损坏输出不产生半个图谱。
      final start = reply.indexOf('{');
      final end = reply.lastIndexOf('}');
      if (start < 0 || end <= start) throw const FormatException('缺少 JSON 对象');
      final raw = jsonDecode(reply.substring(start, end + 1));
      if (raw is! Map || raw['nodes'] is! List || raw['edges'] is! List)
        throw const FormatException('缺少 nodes/edges');
      final nodes = raw['nodes'] as List;
      if (nodes.isEmpty || nodes.length > 30)
        throw const FormatException('节点数量应为 1 至 30');
      final ids = <String, String>{};
      final builtNodes = <GraphNode>[];
      for (var i = 0; i < nodes.length; i++) {
        final item = nodes[i];
        if (item is! Map || item['id'] is! String || item['title'] is! String)
          throw const FormatException('节点结构错误');
        final key = (item['id'] as String).trim();
        final title = (item['title'] as String).trim();
        if (key.isEmpty || title.isEmpty || ids.containsKey(key))
          throw const FormatException('节点 ID 重复或名称为空');
        final id = newEntityId('node');
        ids[key] = id;
        builtNodes.add(
          GraphNode(
            id: id,
            title: title,
            summary: item['summary']?.toString() ?? '',
            x: 100 + (i % 3) * 150.0,
            y: 90 + (i ~/ 3) * 130.0,
          ),
        );
      }
      final edges = <GraphEdge>[];
      for (final item in raw['edges'] as List) {
        if (item is! Map ||
            !ids.containsKey(item['from']) ||
            !ids.containsKey(item['to']) ||
            item['from'] == item['to'])
          throw const FormatException('边引用了未知节点或自身');
        if (edges.any(
          (edge) =>
              edge.from == ids[item['from']] && edge.to == ids[item['to']],
        ))
          continue;
        edges.add(
          GraphEdge(
            from: ids[item['from']]!,
            to: ids[item['to']]!,
            label: item['label']?.toString() ?? '',
          ),
        );
      }
      final title = raw['title']?.toString().trim() ?? '';
      final graph = KnowledgeGraph(
        id: newEntityId('graph'),
        title: title.isEmpty ? prompt : title,
        description: '学习主题：$prompt',
        nodes: builtNodes,
        edges: edges,
      );
      state.store.graphs.insert(0, graph);
      state.store.save();
      state.activeGraphId = graph.id;
      if (!mounted) return;
      setState(() => _selectedNodeId = null);
    } catch (error) {
      if (mounted) setState(() => _generationError = '图谱生成或解析失败：$error');
    } finally {
      if (mounted) setState(() => _generating = false);
    }
  }

  Future<void> _createGraph(BuildContext context) async {
    final controller = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('新建图谱'),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: const InputDecoration(
            labelText: '图谱名称',
            hintText: '例如：线性代数基础',
          ),
          onSubmitted: (_) => Navigator.of(context).pop(true),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('创建'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    final title = controller.text.trim();
    if (title.isEmpty) return;
    final graph = state.store.createGraph(title);
    state.activeGraphId = graph.id;
    setState(() {});
  }

  Future<void> _deleteGraph(BuildContext context, KnowledgeGraph graph) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('删除「${graph.title}」？'),
        content: const Text('图谱与其中的知识点会被删除，关联对话将失去图谱上下文。此操作不可撤销。'),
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
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    state.store.deleteGraph(graph.id);
    state.activeGraphId = state.store.graphs.firstOrNull?.id;
    _selectedNodeId = null;
    setState(() {});
  }

  Future<void> _addNode(BuildContext context, KnowledgeGraph graph) async {
    final title = TextEditingController();
    final summary = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('添加知识点'),
        content: SizedBox(
          width: 420,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: title,
                autofocus: true,
                decoration: const InputDecoration(labelText: '知识点名称'),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: summary,
                maxLines: 3,
                decoration: const InputDecoration(
                  labelText: '备注（可选）',
                  alignLabelWithHint: true,
                ),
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
            child: const Text('添加'),
          ),
        ],
      ),
    );
    if (ok != true || title.text.trim().isEmpty) return;
    final node = state.store.addNode(
      graph,
      title.text.trim(),
      summary: summary.text.trim(),
    );
    setState(() => _selectedNodeId = node.id);
  }

  Future<void> _renameNode(
    BuildContext context,
    KnowledgeGraph graph,
    GraphNode node,
  ) async {
    final title = TextEditingController(text: node.title);
    final summary = TextEditingController(text: node.summary);
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('编辑知识点'),
        content: SizedBox(
          width: 420,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: title,
                autofocus: true,
                decoration: const InputDecoration(labelText: '名称'),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: summary,
                maxLines: 4,
                decoration: const InputDecoration(
                  labelText: '备注',
                  alignLabelWithHint: true,
                ),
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
            child: const Text('保存'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    node.title = title.text.trim().isEmpty ? node.title : title.text.trim();
    node.summary = summary.text.trim();
    state.store.save();
    setState(() {});
  }

  Future<void> _linkDialog(
    BuildContext context,
    KnowledgeGraph graph,
    GraphNode from,
  ) async {
    final candidates = graph.nodes.where((n) => n.id != from.id).toList();
    if (candidates.isEmpty) return;
    final target = await showDialog<GraphNode>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('从「${from.title}」连线到'),
        content: SizedBox(
          width: 380,
          height: 320,
          child: ListView(
            children: [
              for (final n in candidates)
                ListTile(
                  leading: const Icon(Icons.arrow_forward, size: 18),
                  title: Text(n.title),
                  onTap: () => Navigator.of(context).pop(n),
                ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('取消'),
          ),
        ],
      ),
    );
    if (target == null) return;
    state.store.linkNodes(graph, from.id, target.id);
    setState(() {});
  }

  void _openChatForNode(KnowledgeGraph graph, GraphNode node) {
    state.activeGraphId = graph.id;
    state.startSession(graphId: graph.id, nodeId: node.id, title: node.title);
    state.setPage(2);
  }
}

/// 节点画布绘制。
class _GraphPainter extends CustomPainter {
  _GraphPainter({
    required this.graph,
    required this.selectedId,
    required this.scheme,
    required this.textStyle,
  });

  static const double nodeRadius = 42;

  final KnowledgeGraph graph;
  final String? selectedId;
  final ColorScheme scheme;
  final TextStyle textStyle;

  @override
  void paint(Canvas canvas, Size size) {
    final edgePaint = Paint()
      ..color = scheme.outline.withValues(alpha: 0.5)
      ..strokeWidth = 1.6
      ..style = PaintingStyle.stroke;

    for (final edge in graph.edges) {
      final from = graph.nodes.where((n) => n.id == edge.from).firstOrNull;
      final to = graph.nodes.where((n) => n.id == edge.to).firstOrNull;
      if (from == null || to == null) continue;
      final a = Offset(from.x, from.y);
      final b = Offset(to.x, to.y);
      canvas.drawLine(a, b, edgePaint);
      final dir = (b - a);
      if (dir.distance > 1) {
        final unit = dir / dir.distance;
        final tip = b - unit * (nodeRadius + 2);
        final left = tip - unit * 9 + Offset(-unit.dy, unit.dx) * 5;
        final right = tip - unit * 9 - Offset(-unit.dy, unit.dx) * 5;
        canvas.drawPath(
          Path()
            ..moveTo(tip.dx, tip.dy)
            ..lineTo(left.dx, left.dy)
            ..lineTo(right.dx, right.dy)
            ..close(),
          Paint()..color = scheme.outline.withValues(alpha: 0.55),
        );
      }
      if (edge.label.isNotEmpty) {
        final mid = (a + b) / 2;
        _drawText(canvas, edge.label, mid, scheme.onSurfaceVariant, 11);
      }
    }

    for (final node in graph.nodes) {
      final center = Offset(node.x, node.y);
      final isSelected = node.id == selectedId;
      final fill = switch (node.status) {
        NodeStatus.mastered => scheme.primary,
        NodeStatus.learning => scheme.tertiaryContainer,
        NodeStatus.todo => scheme.surfaceContainerHighest,
      };
      final textColor = switch (node.status) {
        NodeStatus.mastered => scheme.onPrimary,
        NodeStatus.learning => scheme.onTertiaryContainer,
        NodeStatus.todo => scheme.onSurfaceVariant,
      };

      if (isSelected) {
        canvas.drawCircle(
          center,
          nodeRadius + 6,
          Paint()..color = scheme.primary.withValues(alpha: 0.22),
        );
      }
      canvas.drawCircle(center, nodeRadius, Paint()..color = fill);
      canvas.drawCircle(
        center,
        nodeRadius,
        Paint()
          ..color = isSelected ? scheme.primary : scheme.outlineVariant
          ..style = PaintingStyle.stroke
          ..strokeWidth = isSelected ? 2.4 : 1.2,
      );

      // 状态角标
      final badge = switch (node.status) {
        NodeStatus.mastered => Icons.check,
        NodeStatus.learning => Icons.play_arrow,
        NodeStatus.todo => null,
      };
      if (badge != null) {
        final icon = _iconPainter(badge, textColor, 13);
        icon.paint(canvas, center + Offset(nodeRadius - 12, -nodeRadius + 2));
      }

      _drawWrapped(
        canvas,
        node.title,
        center,
        textColor,
        11.5,
        maxWidth: nodeRadius * 1.55,
      );
    }
  }

  TextPainter _iconPainter(IconData icon, Color color, double size) {
    final tp = TextPainter(
      text: TextSpan(
        text: String.fromCharCode(icon.codePoint),
        style: TextStyle(
          fontSize: size,
          fontFamily: icon.fontFamily,
          package: icon.fontPackage,
          color: color,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    return tp;
  }

  void _drawText(
    Canvas canvas,
    String text,
    Offset anchor,
    Color color,
    double size,
  ) {
    final tp = TextPainter(
      text: TextSpan(
        text: text,
        style: textStyle.copyWith(color: color, fontSize: size),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    tp.paint(canvas, anchor - Offset(tp.width / 2, tp.height / 2));
  }

  void _drawWrapped(
    Canvas canvas,
    String text,
    Offset center,
    Color color,
    double size, {
    required double maxWidth,
  }) {
    final tp = TextPainter(
      text: TextSpan(
        text: text,
        style: textStyle.copyWith(
          color: color,
          fontSize: size,
          fontWeight: FontWeight.w600,
        ),
      ),
      textDirection: TextDirection.ltr,
      textAlign: TextAlign.center,
      maxLines: 3,
      ellipsis: '…',
    )..layout(maxWidth: maxWidth);
    tp.paint(canvas, center - Offset(tp.width / 2, tp.height / 2));
  }

  @override
  // 图谱模型原地变更；每次状态更新都应重绘节点、边与文本。
  bool shouldRepaint(covariant _GraphPainter old) => true;
}

/// 选中节点后的下方操作面板。
class _NodeInspector extends StatelessWidget {
  const _NodeInspector({
    required this.graph,
    required this.node,
    required this.onCycle,
    required this.onChat,
    required this.onLink,
    required this.onDelete,
    required this.onRename,
  });

  final KnowledgeGraph graph;
  final GraphNode node;
  final VoidCallback onCycle;
  final VoidCallback onChat;
  final VoidCallback onLink;
  final VoidCallback onDelete;
  final VoidCallback onRename;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.surfaceContainerLow,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 12, 18, 14),
        child: Row(
          children: [
            Expanded(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    node.title,
                    style: theme.textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (node.summary.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Text(
                        node.summary,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Chip(
              label: Text(node.status.label),
              avatar: const Icon(Icons.adjust, size: 16),
              onDeleted: onCycle,
              deleteIcon: const Icon(Icons.sync, size: 15),
              deleteButtonTooltipMessage: '切换掌握状态',
            ),
            const SizedBox(width: 6),
            IconButton(
              tooltip: '编辑',
              onPressed: onRename,
              icon: const Icon(Icons.edit_outlined),
            ),
            IconButton(
              tooltip: '连线到…',
              onPressed: onLink,
              icon: const Icon(Icons.add_link),
            ),
            IconButton(
              tooltip: '就这个知识点对话',
              onPressed: onChat,
              icon: const Icon(Icons.forum_outlined),
            ),
            IconButton(
              tooltip: '删除',
              onPressed: onDelete,
              icon: const Icon(Icons.delete_outline),
            ),
          ],
        ),
      ),
    );
  }
}
