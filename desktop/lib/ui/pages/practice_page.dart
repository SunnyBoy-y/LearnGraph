import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../../core/ai_client.dart';
import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 练习页：选择题与简答题，支持模型生成题目与作答记录。
class PracticePage extends StatefulWidget {
  const PracticePage({super.key, required this.state});

  final AppState state;

  @override
  State<PracticePage> createState() => _PracticePageState();
}

class _PracticePageState extends State<PracticePage> {
  String? _currentId;
  String? _selectedOption;
  final _answerInput = TextEditingController();
  bool _submitted = false;
  bool _generating = false;
  String? _feedback;
  String? _error;

  AppState get state => widget.state;

  @override
  void dispose() {
    _answerInput.dispose();
    super.dispose();
  }

  Exercise? get _current {
    if (_currentId == null) return null;
    return state.store.exercises.where((e) => e.id == _currentId).firstOrNull;
  }

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final exercise = _current;

    return Scaffold(
      appBar: AppBar(
        title: const Text('练习'),
        actions: [
          TextButton.icon(
            onPressed: _generating ? null : _generateFromModel,
            icon: _generating
                ? const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.auto_awesome, size: 18),
            label: Text(_generating ? '生成中…' : '模型生成题目'),
          ),
          const SizedBox(width: 8),
          FilledButton.tonalIcon(
            onPressed: () => _manualCreate(context),
            icon: const Icon(Icons.add, size: 18),
            label: const Text('手动出题'),
          ),
          const SizedBox(width: 12),
        ],
      ),
      body: Row(
        children: [
          SizedBox(
            width: 260,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                  child: SectionHeader(
                    title: '题目',
                    subtitle: store.attempts.isEmpty
                        ? '还没有作答记录'
                        : '正确率 ${(store.accuracy * 100).toStringAsFixed(0)}%（${store.correctAttempts}/${store.attempts.length}）',
                  ),
                ),
                Expanded(
                  child: store.exercises.isEmpty
                      ? const Center(
                          child: Padding(
                            padding: EdgeInsets.all(16),
                            child: Text(
                              '暂无题目，用右上角按钮出题。',
                              style: TextStyle(fontSize: 12),
                            ),
                          ),
                        )
                      : ListView.builder(
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                          itemCount: store.exercises.length,
                          itemBuilder: (context, i) {
                            final e = store.exercises[i];
                            final active = e.id == _currentId;
                            return ListTile(
                              selected: active,
                              selectedTileColor: Theme.of(context)
                                  .colorScheme
                                  .primaryContainer
                                  .withValues(alpha: 0.5),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(8),
                              ),
                              leading: Icon(
                                e.kind == ExerciseKind.singleChoice
                                    ? Icons.radio_button_checked
                                    : Icons.short_text,
                                size: 17,
                              ),
                              title: Text(
                                e.question,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                              ),
                              onTap: () => setState(() {
                                _currentId = e.id;
                                _selectedOption = null;
                                _answerInput.clear();
                                _submitted = false;
                                _feedback = null;
                                _error = null;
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
            child: exercise == null
                ? EmptyState(
                    icon: Icons.quiz_outlined,
                    title: '选择一个题目开始',
                    hint: '也可以让模型基于当前图谱自动生成练习题。',
                    action: FilledButton.icon(
                      onPressed: _generating ? null : _generateFromModel,
                      icon: const Icon(Icons.auto_awesome),
                      label: const Text('模型生成题目'),
                    ),
                  )
                : SingleChildScrollView(
                    padding: const EdgeInsets.all(26),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 760),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            exercise.question,
                            style: Theme.of(context).textTheme.titleMedium
                                ?.copyWith(height: 1.5),
                          ),
                          const SizedBox(height: 20),
                          if (exercise.kind == ExerciseKind.singleChoice)
                            ..._buildOptions(exercise)
                          else
                            TextField(
                              controller: _answerInput,
                              minLines: 3,
                              maxLines: 8,
                              enabled: !_submitted,
                              decoration: const InputDecoration(
                                labelText: '你的答案',
                                alignLabelWithHint: true,
                              ),
                            ),
                          const SizedBox(height: 20),
                          Row(
                            children: [
                              FilledButton(
                                onPressed: _submitted
                                    ? null
                                    : () => _submit(exercise),
                                child: const Text('提交答案'),
                              ),
                              const SizedBox(width: 10),
                              if (_submitted)
                                TextButton(
                                  onPressed: () => setState(() {
                                    _submitted = false;
                                    _selectedOption = null;
                                    _answerInput.clear();
                                    _feedback = null;
                                  }),
                                  child: const Text('再答一次'),
                                ),
                              const Spacer(),
                              TextButton.icon(
                                onPressed: () => _askModel(exercise),
                                icon: const Icon(
                                  Icons.forum_outlined,
                                  size: 16,
                                ),
                                label: const Text('就这题对话'),
                              ),
                            ],
                          ),
                          if (_feedback != null) ...[
                            const SizedBox(height: 18),
                            _FeedbackCard(
                              correct: _lastCorrect,
                              answer: exercise.answer,
                              explanation: exercise.explanation,
                              extra: _feedback,
                            ),
                          ],
                          if (_error != null) ...[
                            const SizedBox(height: 12),
                            Text(
                              _error!,
                              style: TextStyle(
                                color: Theme.of(context).colorScheme.error,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
          ),
        ],
      ),
    );
  }

  bool _lastCorrect = false;

  List<Widget> _buildOptions(Exercise exercise) {
    final theme = Theme.of(context);
    return [
      for (var i = 0; i < exercise.options.length; i++)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Material(
            color: _submitted && _isCorrectOption(exercise, i)
                ? theme.colorScheme.primaryContainer
                : theme.colorScheme.surfaceContainerLow,
            borderRadius: BorderRadius.circular(8),
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: _submitted
                  ? null
                  : () => setState(() => _selectedOption = exercise.options[i]),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 12,
                ),
                child: Row(
                  children: [
                    Icon(
                      _selectedOption == exercise.options[i]
                          ? Icons.radio_button_checked
                          : Icons.radio_button_unchecked,
                      size: 18,
                      color: _selectedOption == exercise.options[i]
                          ? theme.colorScheme.primary
                          : theme.colorScheme.outline,
                    ),
                    const SizedBox(width: 12),
                    Expanded(child: Text(exercise.options[i])),
                    if (_submitted && _isCorrectOption(exercise, i))
                      Icon(
                        Icons.check_circle,
                        size: 18,
                        color: theme.colorScheme.primary,
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
    ];
  }

  bool _isCorrectOption(Exercise exercise, int index) {
    final option = exercise.options[index];
    return option.trim() == exercise.answer.trim() ||
        option.trim().startsWith(exercise.answer.trim()) &&
            exercise.answer.trim().isNotEmpty;
  }

  void _submit(Exercise exercise) {
    final response = exercise.kind == ExerciseKind.singleChoice
        ? (_selectedOption ?? '')
        : _answerInput.text.trim();
    if (response.isEmpty) {
      setState(() => _error = '请先作答。');
      return;
    }
    final correct = exercise.kind == ExerciseKind.singleChoice
        ? response.trim() == exercise.answer.trim()
        : _judgeShortAnswer(response, exercise.answer);
    state.store.recordAttempt(
      ExerciseAttempt(
        id: newEntityId('attempt'),
        exerciseId: exercise.id,
        response: response,
        correct: correct,
      ),
    );
    setState(() {
      _submitted = true;
      _lastCorrect = correct;
      _error = null;
      _feedback = correct ? '已记录本次正确作答。' : '再检查一下解题过程。';
    });
  }

  bool _judgeShortAnswer(String response, String answer) {
    final r = response.toLowerCase().replaceAll(RegExp(r'\s+'), '');
    final a = answer.toLowerCase().replaceAll(RegExp(r'\s+'), '');
    if (a.isEmpty) return false;
    if (r == a) return true;
    // 简答题按关键词覆盖率宽松判定，避免因措辞差异判错。
    final keys = a
        .split(RegExp(r'[，,、;；。.]'))
        .where((k) => k.length >= 2)
        .toList();
    if (keys.isEmpty) return r.contains(a);
    final hit = keys.where((k) => r.contains(k)).length;
    return hit / keys.length >= 0.6;
  }

  Future<void> _askModel(Exercise exercise) async {
    state.startSession(
      graphId: exercise.graphId,
      nodeId: exercise.nodeId,
      title: '练习：${exercise.question}',
    );
    state.setPage(2);
  }

  Future<void> _manualCreate(BuildContext context) async {
    final question = TextEditingController();
    final answer = TextEditingController();
    final explanation = TextEditingController();
    final options = TextEditingController();
    var kind = ExerciseKind.singleChoice;

    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('手动出题'),
          content: SizedBox(
            width: 480,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  SegmentedButton<ExerciseKind>(
                    segments: const [
                      ButtonSegment(
                        value: ExerciseKind.singleChoice,
                        label: Text('选择题'),
                      ),
                      ButtonSegment(
                        value: ExerciseKind.shortAnswer,
                        label: Text('简答题'),
                      ),
                    ],
                    selected: {kind},
                    onSelectionChanged: (v) =>
                        setDialogState(() => kind = v.first),
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: question,
                    autofocus: true,
                    maxLines: 3,
                    decoration: const InputDecoration(
                      labelText: '题干',
                      alignLabelWithHint: true,
                    ),
                  ),
                  if (kind == ExerciseKind.singleChoice) ...[
                    const SizedBox(height: 12),
                    TextField(
                      controller: options,
                      maxLines: 4,
                      decoration: const InputDecoration(
                        labelText: '选项',
                        hintText: '每行一个选项',
                        alignLabelWithHint: true,
                      ),
                    ),
                  ],
                  const SizedBox(height: 12),
                  TextField(
                    controller: answer,
                    decoration: InputDecoration(
                      labelText: kind == ExerciseKind.singleChoice
                          ? '正确选项（与某行完全一致）'
                          : '参考答案',
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: explanation,
                    maxLines: 2,
                    decoration: const InputDecoration(
                      labelText: '解析（可选）',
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
      ),
    );
    if (ok != true) return;
    if (question.text.trim().isEmpty || answer.text.trim().isEmpty) return;
    final exercise = Exercise(
      id: newEntityId('ex'),
      question: question.text.trim(),
      kind: kind,
      options: options.text
          .split('\n')
          .map((e) => e.trim())
          .where((e) => e.isNotEmpty)
          .toList(),
      answer: answer.text.trim(),
      explanation: explanation.text.trim(),
      graphId: state.activeGraph?.id,
    );
    state.store.addExercise(exercise);
    setState(() {
      _currentId = exercise.id;
      _submitted = false;
      _selectedOption = null;
      _answerInput.clear();
      _feedback = null;
    });
  }

  /// 让模型基于当前图谱生成一道选择题，JSON 输出后解析入库。
  Future<void> _generateFromModel() async {
    if (!state.settings.hasModelConfig) {
      setState(() => _error = '请先在设置中配置模型服务。');
      return;
    }
    setState(() {
      _generating = true;
      _error = null;
    });
    try {
      final graph = state.activeGraph;
      final nodes =
          graph?.nodes.map((n) => n.title).take(12).join('、') ?? '通用学习';
      final buffer = StringBuffer();
      await state.ai.streamChat(
        messages: [
          const ChatTurn(
            'system',
            '你是出题助手。只输出一个 JSON 对象，不要任何解释或 Markdown 代码块。',
          ),
          ChatTurn(
            'user',
            '围绕这些知识点出一道单选题：$nodes。\n'
                '严格输出：{"question":"题干","options":["A选项","B选项","C选项","D选项"],'
                '"answer":"正确选项原文","explanation":"解析"}',
          ),
        ],
        onDelta: (d) => buffer.write(d),
      );
      if (!mounted) return;
      final parsed = _parseExerciseJson(buffer.toString(), graph);
      if (parsed == null) {
        setState(() => _error = '模型返回格式无法解析，请重试。');
      } else {
        state.store.addExercise(parsed);
        setState(() {
          _currentId = parsed.id;
          _submitted = false;
          _selectedOption = null;
          _feedback = null;
        });
      }
    } on ChatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _generating = false);
    }
  }

  Exercise? _parseExerciseJson(String raw, KnowledgeGraph? graph) {
    var text = raw.trim();
    final start = text.indexOf('{');
    final end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    text = text.substring(start, end + 1);
    try {
      final decoded = _decodeLooseJson(text);
      if (decoded == null) return null;
      final question = decoded['question']?.toString().trim() ?? '';
      final answer = decoded['answer']?.toString().trim() ?? '';
      final options =
          (decoded['options'] as List?)
              ?.map((e) => e.toString().trim())
              .toList() ??
          <String>[];
      if (question.isEmpty || answer.isEmpty || options.isEmpty) return null;
      return Exercise(
        id: newEntityId('ex'),
        question: question,
        options: options,
        answer: answer,
        explanation: decoded['explanation']?.toString() ?? '',
        graphId: graph?.id,
      );
    } catch (_) {
      return null;
    }
  }

  Map<String, dynamic>? _decodeLooseJson(String text) {
    try {
      final v = jsonDecode(text);
      return v is Map<String, dynamic> ? v : null;
    } on FormatException {
      return null;
    }
  }
}

/// 选择正确性提示卡。
class _FeedbackCard extends StatelessWidget {
  const _FeedbackCard({
    required this.correct,
    required this.answer,
    required this.explanation,
    this.extra,
  });

  final bool correct;
  final String answer;
  final String explanation;
  final String? extra;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      color: correct
          ? theme.colorScheme.primaryContainer
          : theme.colorScheme.errorContainer,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  correct ? Icons.check_circle : Icons.cancel,
                  size: 18,
                  color: correct
                      ? theme.colorScheme.onPrimaryContainer
                      : theme.colorScheme.onErrorContainer,
                ),
                const SizedBox(width: 8),
                Text(
                  correct ? '回答正确' : '再想想',
                  style: TextStyle(
                    fontWeight: FontWeight.w600,
                    color: correct
                        ? theme.colorScheme.onPrimaryContainer
                        : theme.colorScheme.onErrorContainer,
                  ),
                ),
              ],
            ),
            if (answer.isNotEmpty) ...[
              const SizedBox(height: 10),
              Text('参考答案：$answer'),
            ],
            if (explanation.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(explanation),
            ],
            if (extra != null && extra!.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(extra!),
            ],
          ],
        ),
      ),
    );
  }
}
