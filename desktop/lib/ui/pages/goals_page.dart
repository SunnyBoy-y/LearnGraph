import 'package:material_ui/material_ui.dart';

import '../../core/app_state.dart';
import '../theme.dart';

/// 目标与日程：设定学习目标、安排每周学习时段。
class GoalsPage extends StatefulWidget {
  const GoalsPage({super.key, required this.state});

  final AppState state;

  @override
  State<GoalsPage> createState() => _GoalsPageState();
}

class _GoalsPageState extends State<GoalsPage> {
  static const _weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  AppState get state => widget.state;

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    return Scaffold(
      appBar: AppBar(
        title: const Text('目标与日程'),
        actions: [
          TextButton.icon(
            onPressed: () => _addGoal(context),
            icon: const Icon(Icons.add, size: 18),
            label: const Text('新目标'),
          ),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: () => _addSlot(context),
            icon: const Icon(Icons.schedule, size: 18),
            label: const Text('加学习时段'),
          ),
          const SizedBox(width: 12),
        ],
      ),
      body: Row(
        children: [
          Expanded(
            flex: 3,
            child: ListView(
              padding: const EdgeInsets.all(20),
              children: [
                SectionHeader(
                  title: '学习目标',
                  subtitle: store.goals.isEmpty ? '还没有目标' : '${store.goals.where((g) => g.completed).length} 个已完成',
                ),
                const SizedBox(height: 12),
                if (store.goals.isEmpty)
                  EmptyState(
                    icon: Icons.flag_outlined,
                    title: '设定第一个目标',
                    hint: '例如：两周内掌握线性代数的秩与零空间，累计投入 300 分钟。',
                    action: FilledButton.icon(
                      onPressed: () => _addGoal(context),
                      icon: const Icon(Icons.add),
                      label: const Text('新建目标'),
                    ),
                  )
                else
                  for (final g in store.goals) ...[
                    Card(
                      margin: const EdgeInsets.only(bottom: 12),
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    g.title,
                                    style: Theme.of(context)
                                        .textTheme
                                        .titleSmall
                                        ?.copyWith(fontWeight: FontWeight.w600),
                                  ),
                                ),
                                if (g.completed)
                                  const Chip(
                                    label: Text('已完成', style: TextStyle(fontSize: 11)),
                                    visualDensity: VisualDensity.compact,
                                  ),
                                IconButton(
                                  tooltip: '记录 15 分钟',
                                  onPressed: () {
                                    g.doneMinutes += 15;
                                    store.save();
                                    setState(() {});
                                  },
                                  icon: const Icon(Icons.add_circle_outline, size: 18),
                                ),
                                IconButton(
                                  tooltip: '删除',
                                  onPressed: () {
                                    store.goals.remove(g);
                                    store.save();
                                    setState(() {});
                                  },
                                  icon: const Icon(Icons.delete_outline, size: 18),
                                ),
                              ],
                            ),
                            if (g.detail.isNotEmpty) ...[
                              const SizedBox(height: 4),
                              Text(
                                g.detail,
                                style: Theme.of(context)
                                    .textTheme
                                    .bodySmall
                                    ?.copyWith(color: Theme.of(context).colorScheme.onSurfaceVariant),
                              ),
                            ],
                            const SizedBox(height: 12),
                            ClipRRect(
                              borderRadius: BorderRadius.circular(5),
                              child: LinearProgressIndicator(
                                value: g.ratio,
                                minHeight: 7,
                                backgroundColor: Theme.of(context).colorScheme.surfaceContainerHighest,
                              ),
                            ),
                            const SizedBox(height: 6),
                            Text(
                              '${g.doneMinutes} / ${g.targetMinutes} 分钟（${(g.ratio * 100).toStringAsFixed(0)}%）',
                              style: Theme.of(context).textTheme.labelSmall,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
              ],
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            flex: 2,
            child: ListView(
              padding: const EdgeInsets.all(20),
              children: [
                SectionHeader(
                  title: '每周学习时段',
                  subtitle: store.slots.isEmpty ? '还没有安排' : '${store.slots.where((s) => s.enabled).length} 个启用',
                ),
                const SizedBox(height: 12),
                if (store.slots.isEmpty)
                  const EmptyState(
                    icon: Icons.calendar_month_outlined,
                    title: '安排固定学习时间',
                    hint: '固定时段能显著降低「什么时候学」的决策成本。',
                  )
                else
                  for (final slot in store.slots)
                    Card(
                      margin: const EdgeInsets.only(bottom: 10),
                      child: ListTile(
                        leading: Icon(
                          slot.enabled ? Icons.event_available : Icons.event_busy_outlined,
                          size: 19,
                        ),
                        title: Text(slot.title),
                        subtitle: Text(
                          '${_weekdays[(slot.weekday - 1).clamp(0, 6)]} '
                          '${(slot.minuteOfDay ~/ 60).toString().padLeft(2, '0')}:'
                          '${(slot.minuteOfDay % 60).toString().padLeft(2, '0')}'
                          ' · ${slot.minutes} 分钟',
                        ),
                        trailing: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Switch(
                              value: slot.enabled,
                              onChanged: (v) {
                                slot.enabled = v;
                                store.save();
                                setState(() {});
                              },
                            ),
                            IconButton(
                              icon: const Icon(Icons.delete_outline, size: 17),
                              onPressed: () {
                                store.deleteSlot(slot.id);
                                setState(() {});
                              },
                            ),
                          ],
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

  Future<void> _addGoal(BuildContext context) async {
    final title = TextEditingController();
    final detail = TextEditingController();
    final minutes = TextEditingController(text: '300');
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('新建学习目标'),
        content: SizedBox(
          width: 460,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: title,
                autofocus: true,
                decoration: const InputDecoration(labelText: '目标', hintText: '掌握线性代数的秩与零空间'),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: detail,
                maxLines: 2,
                decoration: const InputDecoration(labelText: '说明（可选）', alignLabelWithHint: true),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: minutes,
                keyboardType: TextInputType.number,
                decoration: const InputDecoration(labelText: '计划投入（分钟）'),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('创建')),
        ],
      ),
    );
    if (ok != true || title.text.trim().isEmpty) return;
    final target = int.tryParse(minutes.text.trim()) ?? 300;
    state.store.addGoal(title.text.trim(), detail: detail.text.trim(), targetMinutes: target);
    setState(() {});
  }

  Future<void> _addSlot(BuildContext context) async {
    final title = TextEditingController(text: '晚间学习');
    var weekday = 1;
    var hour = 20;
    var minutes = 45;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('新增学习时段'),
          content: SizedBox(
            width: 440,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: title,
                  decoration: const InputDecoration(labelText: '名称'),
                ),
                const SizedBox(height: 14),
                DropdownButtonFormField<int>(
                  initialValue: weekday,
                  decoration: const InputDecoration(labelText: '星期'),
                  items: [
                    for (var i = 1; i <= 7; i++)
                      DropdownMenuItem(value: i, child: Text(_weekdays[i - 1])),
                  ],
                  onChanged: (v) => setDialogState(() => weekday = v ?? 1),
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(
                      child: DropdownButtonFormField<int>(
                        initialValue: hour,
                        decoration: const InputDecoration(labelText: '开始时间'),
                        items: [
                          for (var h = 5; h <= 23; h++)
                            DropdownMenuItem(
                              value: h,
                              child: Text('${h.toString().padLeft(2, '0')}:00'),
                            ),
                        ],
                        onChanged: (v) => setDialogState(() => hour = v ?? 20),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: DropdownButtonFormField<int>(
                        initialValue: minutes,
                        decoration: const InputDecoration(labelText: '时长'),
                        items: [
                          for (final m in [25, 45, 60, 90])
                            DropdownMenuItem(value: m, child: Text('$m 分钟')),
                        ],
                        onChanged: (v) => setDialogState(() => minutes = v ?? 45),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('添加')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    state.store.addSlot(
      title.text.trim().isEmpty ? '学习时段' : title.text.trim(),
      weekday,
      hour * 60,
      minutes,
    );
    setState(() {});
  }
}
