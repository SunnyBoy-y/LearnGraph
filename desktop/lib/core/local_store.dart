import 'dart:convert';
import 'dart:io';

import 'app_paths.dart';
import 'models.dart';

/// 本地单文件仓库。解析和导入先完成全量验证，落盘成功后才提交内存。
/// 损坏文件改名保留为恢复副本；读取或备份失败时向启动界面报告。
class LocalStore {
  LocalStore(this.paths);

  final AppPaths paths;

  final List<KnowledgeGraph> graphs = [];
  final List<ChatSession> sessions = [];
  final List<Exercise> exercises = [];
  final List<ExerciseAttempt> attempts = [];
  final List<LearningResource> resources = [];
  final List<MemoryEntry> memories = [];
  final List<ReflectionEntry> reflections = [];
  final List<LearningGoal> goals = [];
  final List<StudySlot> slots = [];

  bool _loaded = false;
  String? lastRecoveryNotice;

  bool get isLoaded => _loaded;

  void load() {
    final file = paths.databaseFile;
    // 重载失败时保留已有集合，并禁止后续自动保存覆盖尚未读取的数据。
    _loaded = false;
    lastRecoveryNotice = null;
    if (!file.existsSync()) {
      if (FileSystemEntity.typeSync(file.path) !=
          FileSystemEntityType.notFound) {
        throw FileSystemException('数据路径不是普通文件', file.path);
      }
      _commit(_StoreData.empty());
      _loaded = true;
      return;
    }
    final text = file.readAsStringSync();
    try {
      final decoded = jsonDecode(text);
      if (decoded is! Map<String, dynamic>) {
        throw const FormatException('数据根节点必须为对象');
      }
      _commit(_StoreData.parse(decoded));
      _loaded = true;
    } on FormatException {
      final stamp = DateTime.now().microsecondsSinceEpoch;
      final backup = File('${file.path}.corrupt-$stamp');
      // 副本失败时抛出异常，主文件及已有内存均保持原状。
      file.renameSync(backup.path);
      _commit(_StoreData.empty());
      lastRecoveryNotice =
          '数据格式异常，原件已保留，恢复副本为 ${backup.uri.pathSegments.last}。';
      _loaded = true;
    }
  }

  /// 校验备份数据，不修改仓库；省略 version 的早期文档按版本 1 处理。
  static void validateJson(Map<String, dynamic> json) {
    _StoreData.parse(json);
  }

  /// 全量恢复备份。格式验证或落盘失败时，现有内存与主文件保持原状。
  void replaceFromJson(Map<String, dynamic> json) {
    _ensureLoaded();
    final next = _StoreData.parse(json);
    _writeJson(next.toJson());
    _commit(next);
  }

  void _commit(_StoreData data) {
    graphs
      ..clear()
      ..addAll(data.graphs);
    sessions
      ..clear()
      ..addAll(data.sessions);
    exercises
      ..clear()
      ..addAll(data.exercises);
    attempts
      ..clear()
      ..addAll(data.attempts);
    resources
      ..clear()
      ..addAll(data.resources);
    memories
      ..clear()
      ..addAll(data.memories);
    reflections
      ..clear()
      ..addAll(data.reflections);
    goals
      ..clear()
      ..addAll(data.goals);
    slots
      ..clear()
      ..addAll(data.slots);
  }

  void _ensureLoaded() {
    if (!_loaded) throw StateError('请先成功读取本地数据再保存');
  }

  Map<String, dynamic> toJson() => {
    'version': 1,
    'graphs': graphs.map((e) => e.toJson()).toList(),
    'sessions': sessions.map((e) => e.toJson()).toList(),
    'exercises': exercises.map((e) => e.toJson()).toList(),
    'attempts': attempts.map((e) => e.toJson()).toList(),
    'resources': resources.map((e) => e.toJson()).toList(),
    'memories': memories.map((e) => e.toJson()).toList(),
    'reflections': reflections.map((e) => e.toJson()).toList(),
    'goals': goals.map((e) => e.toJson()).toList(),
    'slots': slots.map((e) => e.toJson()).toList(),
  };

  void save() {
    _ensureLoaded();
    final json = toJson();
    validateJson(json);
    _writeJson(json);
  }

  void _writeJson(Map<String, dynamic> json) {
    final file = paths.databaseFile;
    final temp = File('${file.path}.tmp');
    final text = const JsonEncoder.withIndent('  ').convert(json);
    try {
      temp.writeAsStringSync(text, flush: true);
      temp.renameSync(file.path);
    } finally {
      if (temp.existsSync()) temp.deleteSync();
    }
  }

  // ---------- 图谱 ----------

  KnowledgeGraph? graphById(String? id) {
    if (id == null) return null;
    for (final g in graphs) {
      if (g.id == id) return g;
    }
    return null;
  }

  KnowledgeGraph createGraph(String title, {String description = ''}) {
    final graph = KnowledgeGraph(
      id: newEntityId('graph'),
      title: title,
      description: description,
    );
    graphs.insert(0, graph);
    save();
    return graph;
  }

  void deleteGraph(String id) {
    graphs.removeWhere((g) => g.id == id);
    for (final s in sessions) {
      if (s.graphId == id) s.graphId = null;
    }
    save();
  }

  GraphNode addNode(KnowledgeGraph graph, String title, {String summary = ''}) {
    final node = GraphNode(
      id: newEntityId('node'),
      title: title,
      summary: summary,
      x: 120.0 + (graph.nodes.length % 4) * 220,
      y: 120.0 + (graph.nodes.length ~/ 4) * 160,
    );
    graph.nodes.add(node);
    save();
    return node;
  }

  void linkNodes(
    KnowledgeGraph graph,
    String from,
    String to, {
    String label = '',
  }) {
    if (from == to) return;
    final exists = graph.edges.any((e) => e.from == from && e.to == to);
    if (exists) return;
    graph.edges.add(GraphEdge(from: from, to: to, label: label));
    save();
  }

  void cycleNodeStatus(KnowledgeGraph graph, String nodeId) {
    for (final n in graph.nodes) {
      if (n.id == nodeId) {
        n.status = switch (n.status) {
          NodeStatus.todo => NodeStatus.learning,
          NodeStatus.learning => NodeStatus.mastered,
          NodeStatus.mastered => NodeStatus.todo,
        };
      }
    }
    save();
  }

  // ---------- 对话 ----------

  ChatSession createSession({
    String? graphId,
    String? nodeId,
    String title = '新对话',
  }) {
    final session = ChatSession(
      id: newEntityId('session'),
      title: title,
      graphId: graphId,
      nodeId: nodeId,
    );
    sessions.insert(0, session);
    save();
    return session;
  }

  ChatSession? sessionById(String? id) {
    if (id == null) return null;
    for (final s in sessions) {
      if (s.id == id) return s;
    }
    return null;
  }

  void deleteSession(String id) {
    sessions.removeWhere((s) => s.id == id);
    save();
  }

  void appendMessage(ChatSession session, ChatMessage message) {
    session.messages.add(message);
    session.updatedAt = DateTime.now();
    if (session.title == '新对话' && message.role == MessageRole.user) {
      final text = message.content.trim();
      session.title = text.length <= 24 ? text : '${text.substring(0, 24)}…';
    }
    save();
  }

  // ---------- 练习 ----------

  Exercise addExercise(Exercise exercise) {
    exercises.insert(0, exercise);
    save();
    return exercise;
  }

  void recordAttempt(ExerciseAttempt attempt) {
    attempts.insert(0, attempt);
    save();
  }

  int get correctAttempts => attempts.where((a) => a.correct).length;

  double get accuracy =>
      attempts.isEmpty ? 0 : correctAttempts / attempts.length;

  // ---------- 资料 ----------

  LearningResource addResource(LearningResource resource) {
    resources.insert(0, resource);
    save();
    return resource;
  }

  void deleteResource(String id) {
    resources.removeWhere((r) => r.id == id);
    save();
  }

  // ---------- 记忆 ----------

  MemoryEntry addMemory(
    String content, {
    String source = '',
    List<String> tags = const [],
  }) {
    final entry = MemoryEntry(
      id: newEntityId('mem'),
      content: content,
      source: source,
      tags: tags,
    );
    memories.insert(0, entry);
    save();
    return entry;
  }

  void deleteMemory(String id) {
    memories.removeWhere((m) => m.id == id);
    save();
  }

  /// 关键词检索记忆，用于给对话拼装上下文。
  List<MemoryEntry> searchMemories(String query, {int limit = 5}) {
    final q = query.trim().toLowerCase();
    if (q.isEmpty) return const [];
    final scored = <MapEntry<MemoryEntry, int>>[];
    for (final m in memories) {
      var score = 0;
      final text = m.content.toLowerCase();
      if (text.contains(q)) score += 10;
      for (final token in q.split(RegExp(r'\s+'))) {
        if (token.isEmpty) continue;
        if (text.contains(token)) score += 3;
        if (m.tags.any((t) => t.toLowerCase().contains(token))) score += 2;
      }
      if (score > 0) scored.add(MapEntry(m, score));
    }
    scored.sort((a, b) => b.value.compareTo(a.value));
    return scored.take(limit).map((e) => e.key).toList();
  }

  // ---------- 反思 ----------

  ReflectionEntry addReflection(
    String title,
    String content, {
    String? linkedNodeId,
  }) {
    final entry = ReflectionEntry(
      id: newEntityId('ref'),
      title: title,
      content: content,
      linkedNodeId: linkedNodeId,
    );
    reflections.insert(0, entry);
    save();
    return entry;
  }

  void deleteReflection(String id) {
    reflections.removeWhere((r) => r.id == id);
    save();
  }

  // ---------- 目标与日程 ----------

  LearningGoal addGoal(
    String title, {
    String detail = '',
    int targetMinutes = 300,
  }) {
    final goal = LearningGoal(
      id: newEntityId('goal'),
      title: title,
      detail: detail,
      targetMinutes: targetMinutes,
    );
    goals.insert(0, goal);
    save();
    return goal;
  }

  void addStudyMinutes(int minutes) {
    for (final g in goals) {
      if (!g.completed) {
        g.doneMinutes += minutes;
        break;
      }
    }
    save();
  }

  StudySlot addSlot(String title, int weekday, int minuteOfDay, int minutes) {
    final slot = StudySlot(
      id: newEntityId('slot'),
      title: title,
      weekday: weekday,
      minuteOfDay: minuteOfDay,
      minutes: minutes,
    );
    slots.add(slot);
    save();
    return slot;
  }

  void deleteSlot(String id) {
    slots.removeWhere((s) => s.id == id);
    save();
  }

  /// 首页统计：总节点、已掌握、今日对话数、练习正确率。
  int get totalNodes => graphs.fold(0, (sum, g) => sum + g.nodes.length);

  int get masteredNodes => graphs.fold(0, (sum, g) => sum + g.masteredCount);

  int get todaySessionCount {
    final now = DateTime.now();
    return sessions
        .where(
          (s) =>
              s.updatedAt.year == now.year &&
              s.updatedAt.month == now.month &&
              s.updatedAt.day == now.day,
        )
        .length;
  }

  /// 连续学习天数：按对话/练习/反思的活动日期回溯。
  int get streakDays {
    final days = <String>{};
    void mark(DateTime d) => days.add('${d.year}-${d.month}-${d.day}');
    for (final s in sessions) {
      mark(s.updatedAt);
    }
    for (final a in attempts) {
      mark(a.createdAt);
    }
    for (final r in reflections) {
      mark(r.createdAt);
    }
    var streak = 0;
    var cursor = DateTime.now();
    while (true) {
      final key = '${cursor.year}-${cursor.month}-${cursor.day}';
      if (days.contains(key)) {
        streak++;
        cursor = cursor.subtract(const Duration(days: 1));
      } else {
        break;
      }
    }
    return streak;
  }
}

class _StoreData {
  _StoreData();

  factory _StoreData.empty() => _StoreData.parse(const {'version': 1});

  factory _StoreData.parse(Map<String, dynamic> json) {
    final version = json.containsKey('version') ? json['version'] : 1;
    if (version is! int || version != 1) {
      throw const FormatException('数据版本暂未支持');
    }
    if (!json.keys.any(
      const {
        'version',
        'graphs',
        'sessions',
        'exercises',
        'attempts',
        'resources',
        'memories',
        'reflections',
        'goals',
        'slots',
      }.contains,
    )) {
      throw const FormatException('文档缺少本地数据字段');
    }
    final data = _StoreData();
    data.graphs = _entities(json, 'graphs', 'graph', KnowledgeGraph.fromJson);
    data.sessions = _entities(
      json,
      'sessions',
      'session',
      ChatSession.fromJson,
    );
    data.exercises = _entities(
      json,
      'exercises',
      'exercise',
      Exercise.fromJson,
    );
    data.attempts = _entities(
      json,
      'attempts',
      'attempt',
      ExerciseAttempt.fromJson,
    );
    data.resources = _entities(
      json,
      'resources',
      'resource',
      LearningResource.fromJson,
    );
    data.memories = _entities(json, 'memories', 'memory', MemoryEntry.fromJson);
    data.reflections = _entities(
      json,
      'reflections',
      'reflection',
      ReflectionEntry.fromJson,
    );
    data.goals = _entities(json, 'goals', 'goal', LearningGoal.fromJson);
    data.slots = _entities(json, 'slots', 'slot', StudySlot.fromJson);
    return data;
  }

  late final List<KnowledgeGraph> graphs;
  late final List<ChatSession> sessions;
  late final List<Exercise> exercises;
  late final List<ExerciseAttempt> attempts;
  late final List<LearningResource> resources;
  late final List<MemoryEntry> memories;
  late final List<ReflectionEntry> reflections;
  late final List<LearningGoal> goals;
  late final List<StudySlot> slots;

  Map<String, dynamic> toJson() => {
    'version': 1,
    'graphs': graphs.map((e) => e.toJson()).toList(),
    'sessions': sessions.map((e) => e.toJson()).toList(),
    'exercises': exercises.map((e) => e.toJson()).toList(),
    'attempts': attempts.map((e) => e.toJson()).toList(),
    'resources': resources.map((e) => e.toJson()).toList(),
    'memories': memories.map((e) => e.toJson()).toList(),
    'reflections': reflections.map((e) => e.toJson()).toList(),
    'goals': goals.map((e) => e.toJson()).toList(),
    'slots': slots.map((e) => e.toJson()).toList(),
  };

  static List<T> _entities<T>(
    Map<String, dynamic> parent,
    String key,
    String kind,
    T Function(Map<String, dynamic>) parse,
  ) {
    if (!parent.containsKey(key)) return <T>[];
    final raw = parent[key];
    if (raw is! List) throw FormatException('$key 必须为列表');
    final result = <T>[];
    final ids = <String>{};
    for (var i = 0; i < raw.length; i++) {
      final item = raw[i];
      if (item is! Map<String, dynamic>)
        throw FormatException('$key[$i] 必须为对象');
      _validateEntity(item, kind, '$key[$i]');
      if (kind != 'edge' && !ids.add(item['id'] as String)) {
        throw FormatException('$key 包含重复 id');
      }
      result.add(parse(item));
    }
    return result;
  }

  static void _validateEntity(
    Map<String, dynamic> value,
    String kind,
    String path,
  ) {
    const stringFields = {
      'node': ['id', 'title', 'summary', 'status'],
      'edge': ['from', 'to', 'label'],
      'graph': ['id', 'title', 'description', 'createdAt'],
      'message': ['id', 'role', 'content', 'createdAt', 'model'],
      'session': ['id', 'title', 'graphId', 'nodeId', 'updatedAt'],
      'exercise': [
        'id',
        'question',
        'kind',
        'answer',
        'explanation',
        'nodeId',
        'graphId',
      ],
      'attempt': ['id', 'exerciseId', 'response', 'createdAt'],
      'resource': [
        'id',
        'title',
        'content',
        'fileName',
        'summary',
        'createdAt',
      ],
      'memory': ['id', 'content', 'source', 'createdAt'],
      'reflection': ['id', 'title', 'content', 'linkedNodeId', 'createdAt'],
      'goal': ['id', 'title', 'detail', 'dueDate', 'createdAt'],
      'slot': ['id', 'title'],
    };
    const nullable = {'graphId', 'nodeId', 'linkedNodeId', 'dueDate'};
    for (final key in stringFields[kind]!) {
      if (!value.containsKey(key)) continue;
      final field = value[key];
      if (field == null && nullable.contains(key)) continue;
      if (field is! String) throw FormatException('$path.$key 必须为文本');
      if ((key.endsWith('At') || key == 'dueDate') &&
          DateTime.tryParse(field) == null) {
        throw FormatException('$path.$key 日期格式异常');
      }
    }
    for (final key in kind == 'edge' ? ['from', 'to'] : ['id']) {
      if (value[key] is! String || (value[key] as String).trim().isEmpty) {
        throw FormatException('$path.$key 缺失');
      }
    }
    void checkEnum(String key, List<String> allowed) {
      if (value.containsKey(key) && !allowed.contains(value[key])) {
        throw FormatException('$path.$key 取值异常');
      }
    }

    if (kind == 'node') checkEnum('status', ['todo', 'learning', 'mastered']);
    if (kind == 'message') checkEnum('role', ['user', 'assistant', 'system']);
    if (kind == 'exercise') checkEnum('kind', ['singleChoice', 'shortAnswer']);
    for (final key in ['error', 'correct', 'enabled']) {
      if (value.containsKey(key) && value[key] is! bool) {
        throw FormatException('$path.$key 必须为布尔值');
      }
    }
    for (final key in ['tags', 'options']) {
      if (!value.containsKey(key)) continue;
      final field = value[key];
      if (field is! List || field.any((item) => item is! String)) {
        throw FormatException('$path.$key 必须为文本列表');
      }
    }
    if (kind == 'exercise' && value['kind'] != 'shortAnswer') {
      final options = value['options'];
      final answer = value['answer'];
      if (options is List && options.isNotEmpty) {
        if (options.any((item) => (item as String).trim().isEmpty)) {
          throw FormatException('$path.options 存在空选项');
        }
        if (answer is String && !options.contains(answer)) {
          throw FormatException('$path.answer 必须匹配一个选项');
        }
      }
    }
    for (final key in ['x', 'y']) {
      if (!value.containsKey(key)) continue;
      final field = value[key];
      if (field is! num || !field.isFinite)
        throw FormatException('$path.$key 数值异常');
    }
    const ranges = {
      'targetMinutes': [0, 1000000000],
      'doneMinutes': [0, 1000000000],
      'weekday': [1, 7],
      'minuteOfDay': [0, 1439],
      'minutes': [0, 1440],
    };
    for (final entry in ranges.entries) {
      if (!value.containsKey(entry.key)) continue;
      final field = value[entry.key];
      if (field is! int || field < entry.value[0] || field > entry.value[1]) {
        throw FormatException('$path.${entry.key} 数值超出范围');
      }
    }
    if (kind == 'graph') {
      _entities(value, 'nodes', 'node', GraphNode.fromJson);
      _entities(value, 'edges', 'edge', GraphEdge.fromJson);
    }
    if (kind == 'session')
      _entities(value, 'messages', 'message', ChatMessage.fromJson);
  }
}
