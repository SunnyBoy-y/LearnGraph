/// 本地数据模型。
///
/// 这些类型是 LearnGraph 网页版核心概念的原生实现：知识图谱、学习对话、
/// 练习记录、学习资料、记忆条目、反思、目标与日程。全部可 JSON 序列化，
/// 持久化在 exe 目录下的 `learngraph.json`。
library;

int _lastIdTick = 0;

String _newId(String prefix) {
  final now = DateTime.now().microsecondsSinceEpoch;
  _lastIdTick = now > _lastIdTick ? now : _lastIdTick + 1;
  return '$prefix-$_lastIdTick';
}

/// 图谱节点状态：待学 / 在学 / 已掌握。
enum NodeStatus { todo, learning, mastered }

extension NodeStatusX on NodeStatus {
  static NodeStatus parse(String? raw) => switch (raw) {
    'learning' => NodeStatus.learning,
    'mastered' => NodeStatus.mastered,
    _ => NodeStatus.todo,
  };

  String get label => switch (this) {
    NodeStatus.todo => '待学',
    NodeStatus.learning => '在学',
    NodeStatus.mastered => '已掌握',
  };

  double get progress => switch (this) {
    NodeStatus.todo => 0.0,
    NodeStatus.learning => 0.5,
    NodeStatus.mastered => 1.0,
  };
}

class GraphNode {
  GraphNode({
    required this.id,
    required this.title,
    this.summary = '',
    this.status = NodeStatus.todo,
    this.x = 0,
    this.y = 0,
    List<String>? tags,
  }) : tags = List<String>.of(tags ?? const <String>[]);

  final String id;
  String title;
  String summary;
  NodeStatus status;
  double x;
  double y;
  List<String> tags;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'summary': summary,
    'status': status.name,
    'x': x,
    'y': y,
    'tags': List<String>.of(tags),
  };

  factory GraphNode.fromJson(Map<String, dynamic> json) => GraphNode(
    id: json['id'] as String? ?? _newId('node'),
    title: json['title'] as String? ?? '未命名节点',
    summary: json['summary'] as String? ?? '',
    status: NodeStatusX.parse(json['status'] as String?),
    x: (json['x'] as num?)?.toDouble() ?? 0,
    y: (json['y'] as num?)?.toDouble() ?? 0,
    tags: (json['tags'] as List?)?.map((e) => e.toString()).toList() ?? [],
  );
}

class GraphEdge {
  GraphEdge({required this.from, required this.to, this.label = ''});

  final String from;
  final String to;
  String label;

  Map<String, dynamic> toJson() => {'from': from, 'to': to, 'label': label};

  factory GraphEdge.fromJson(Map<String, dynamic> json) => GraphEdge(
    from: json['from'] as String? ?? '',
    to: json['to'] as String? ?? '',
    label: json['label'] as String? ?? '',
  );
}

class KnowledgeGraph {
  KnowledgeGraph({
    required this.id,
    required this.title,
    this.description = '',
    List<GraphNode>? nodes,
    List<GraphEdge>? edges,
    DateTime? createdAt,
  }) : nodes = List<GraphNode>.of(nodes ?? const <GraphNode>[]),
       edges = List<GraphEdge>.of(edges ?? const <GraphEdge>[]),
       createdAt = createdAt ?? DateTime.now();

  final String id;
  String title;
  String description;
  List<GraphNode> nodes;
  List<GraphEdge> edges;
  final DateTime createdAt;

  int get masteredCount =>
      nodes.where((n) => n.status == NodeStatus.mastered).length;

  double get masteryRatio => nodes.isEmpty ? 0 : masteredCount / nodes.length;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'description': description,
    'nodes': nodes.map((n) => n.toJson()).toList(),
    'edges': edges.map((e) => e.toJson()).toList(),
    'createdAt': createdAt.toIso8601String(),
  };

  factory KnowledgeGraph.fromJson(Map<String, dynamic> json) => KnowledgeGraph(
    id: json['id'] as String? ?? _newId('graph'),
    title: json['title'] as String? ?? '未命名图谱',
    description: json['description'] as String? ?? '',
    nodes:
        (json['nodes'] as List?)
            ?.map((e) => GraphNode.fromJson(e as Map<String, dynamic>))
            .toList() ??
        <GraphNode>[],
    edges:
        (json['edges'] as List?)
            ?.map((e) => GraphEdge.fromJson(e as Map<String, dynamic>))
            .toList() ??
        <GraphEdge>[],
    createdAt:
        DateTime.tryParse(json['createdAt'] as String? ?? '') ?? DateTime.now(),
  );
}

enum MessageRole { user, assistant, system }

class ChatMessage {
  ChatMessage({
    required this.id,
    required this.role,
    required this.content,
    DateTime? createdAt,
    this.model = '',
    this.error = false,
  }) : createdAt = createdAt ?? DateTime.now();

  final String id;
  final MessageRole role;
  String content;
  final DateTime createdAt;
  final String model;
  bool error;

  Map<String, dynamic> toJson() => {
    'id': id,
    'role': role.name,
    'content': content,
    'createdAt': createdAt.toIso8601String(),
    'model': model,
    'error': error,
  };

  factory ChatMessage.fromJson(Map<String, dynamic> json) => ChatMessage(
    id: json['id'] as String? ?? _newId('msg'),
    role: MessageRole.values.firstWhere(
      (r) => r.name == json['role'],
      orElse: () => MessageRole.assistant,
    ),
    content: json['content'] as String? ?? '',
    createdAt:
        DateTime.tryParse(json['createdAt'] as String? ?? '') ?? DateTime.now(),
    model: json['model'] as String? ?? '',
    error: json['error'] as bool? ?? false,
  );
}

class ChatSession {
  ChatSession({
    required this.id,
    required this.title,
    this.graphId,
    this.nodeId,
    List<ChatMessage>? messages,
    DateTime? updatedAt,
  }) : messages = List<ChatMessage>.of(messages ?? const <ChatMessage>[]),
       updatedAt = updatedAt ?? DateTime.now();

  final String id;
  String title;
  String? graphId;
  String? nodeId;
  List<ChatMessage> messages;
  DateTime updatedAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'graphId': graphId,
    'nodeId': nodeId,
    'messages': messages.map((m) => m.toJson()).toList(),
    'updatedAt': updatedAt.toIso8601String(),
  };

  factory ChatSession.fromJson(Map<String, dynamic> json) => ChatSession(
    id: json['id'] as String? ?? _newId('session'),
    title: json['title'] as String? ?? '新对话',
    graphId: json['graphId'] as String?,
    nodeId: json['nodeId'] as String?,
    messages:
        (json['messages'] as List?)
            ?.map((e) => ChatMessage.fromJson(e as Map<String, dynamic>))
            .toList() ??
        <ChatMessage>[],
    updatedAt:
        DateTime.tryParse(json['updatedAt'] as String? ?? '') ?? DateTime.now(),
  );
}

enum ExerciseKind { singleChoice, shortAnswer }

class Exercise {
  Exercise({
    required this.id,
    required this.question,
    this.kind = ExerciseKind.singleChoice,
    List<String>? options,
    this.answer = '',
    this.explanation = '',
    this.nodeId,
    this.graphId,
  }) : options = List<String>.of(options ?? const <String>[]);

  final String id;
  String question;
  ExerciseKind kind;
  List<String> options;
  String answer;
  String explanation;
  String? nodeId;
  String? graphId;

  Map<String, dynamic> toJson() => {
    'id': id,
    'question': question,
    'kind': kind.name,
    'options': List<String>.of(options),
    'answer': answer,
    'explanation': explanation,
    'nodeId': nodeId,
    'graphId': graphId,
  };

  factory Exercise.fromJson(Map<String, dynamic> json) => Exercise(
    id: json['id'] as String? ?? _newId('ex'),
    question: json['question'] as String? ?? '',
    kind: ExerciseKind.values.firstWhere(
      (k) => k.name == json['kind'],
      orElse: () => ExerciseKind.singleChoice,
    ),
    options:
        (json['options'] as List?)?.map((e) => e.toString()).toList() ?? [],
    answer: json['answer'] as String? ?? '',
    explanation: json['explanation'] as String? ?? '',
    nodeId: json['nodeId'] as String?,
    graphId: json['graphId'] as String?,
  );
}

class ExerciseAttempt {
  ExerciseAttempt({
    required this.id,
    required this.exerciseId,
    required this.response,
    required this.correct,
    DateTime? createdAt,
  }) : createdAt = createdAt ?? DateTime.now();

  final String id;
  final String exerciseId;
  final String response;
  final bool correct;
  final DateTime createdAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'exerciseId': exerciseId,
    'response': response,
    'correct': correct,
    'createdAt': createdAt.toIso8601String(),
  };

  factory ExerciseAttempt.fromJson(Map<String, dynamic> json) =>
      ExerciseAttempt(
        id: json['id'] as String? ?? _newId('attempt'),
        exerciseId: json['exerciseId'] as String? ?? '',
        response: json['response'] as String? ?? '',
        correct: json['correct'] as bool? ?? false,
        createdAt:
            DateTime.tryParse(json['createdAt'] as String? ?? '') ??
            DateTime.now(),
      );
}

class LearningResource {
  LearningResource({
    required this.id,
    required this.title,
    this.content = '',
    this.fileName = '',
    this.summary = '',
    List<String>? tags,
    DateTime? createdAt,
  }) : tags = List<String>.of(tags ?? const <String>[]),
       createdAt = createdAt ?? DateTime.now();

  final String id;
  String title;
  String content;
  String fileName;
  String summary;
  List<String> tags;
  final DateTime createdAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'content': content,
    'fileName': fileName,
    'summary': summary,
    'tags': List<String>.of(tags),
    'createdAt': createdAt.toIso8601String(),
  };

  factory LearningResource.fromJson(Map<String, dynamic> json) =>
      LearningResource(
        id: json['id'] as String? ?? _newId('res'),
        title: json['title'] as String? ?? '未命名资料',
        content: json['content'] as String? ?? '',
        fileName: json['fileName'] as String? ?? '',
        summary: json['summary'] as String? ?? '',
        tags: (json['tags'] as List?)?.map((e) => e.toString()).toList() ?? [],
        createdAt:
            DateTime.tryParse(json['createdAt'] as String? ?? '') ??
            DateTime.now(),
      );
}

class MemoryEntry {
  MemoryEntry({
    required this.id,
    required this.content,
    this.source = '',
    List<String>? tags,
    DateTime? createdAt,
  }) : tags = List<String>.of(tags ?? const <String>[]),
       createdAt = createdAt ?? DateTime.now();

  final String id;
  String content;
  String source;
  List<String> tags;
  final DateTime createdAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'content': content,
    'source': source,
    'tags': List<String>.of(tags),
    'createdAt': createdAt.toIso8601String(),
  };

  factory MemoryEntry.fromJson(Map<String, dynamic> json) => MemoryEntry(
    id: json['id'] as String? ?? _newId('mem'),
    content: json['content'] as String? ?? '',
    source: json['source'] as String? ?? '',
    tags: (json['tags'] as List?)?.map((e) => e.toString()).toList() ?? [],
    createdAt:
        DateTime.tryParse(json['createdAt'] as String? ?? '') ?? DateTime.now(),
  );
}

class ReflectionEntry {
  ReflectionEntry({
    required this.id,
    required this.title,
    this.content = '',
    this.linkedNodeId,
    DateTime? createdAt,
  }) : createdAt = createdAt ?? DateTime.now();

  final String id;
  String title;
  String content;
  String? linkedNodeId;
  final DateTime createdAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'content': content,
    'linkedNodeId': linkedNodeId,
    'createdAt': createdAt.toIso8601String(),
  };

  factory ReflectionEntry.fromJson(Map<String, dynamic> json) =>
      ReflectionEntry(
        id: json['id'] as String? ?? _newId('ref'),
        title: json['title'] as String? ?? '未命名反思',
        content: json['content'] as String? ?? '',
        linkedNodeId: json['linkedNodeId'] as String?,
        createdAt:
            DateTime.tryParse(json['createdAt'] as String? ?? '') ??
            DateTime.now(),
      );
}

class LearningGoal {
  LearningGoal({
    required this.id,
    required this.title,
    this.detail = '',
    this.targetMinutes = 300,
    this.doneMinutes = 0,
    this.dueDate,
    DateTime? createdAt,
  }) : createdAt = createdAt ?? DateTime.now();

  final String id;
  String title;
  String detail;
  int targetMinutes;
  int doneMinutes;
  DateTime? dueDate;
  final DateTime createdAt;

  double get ratio =>
      targetMinutes <= 0 ? 0 : (doneMinutes / targetMinutes).clamp(0.0, 1.0);

  bool get completed => doneMinutes >= targetMinutes;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'detail': detail,
    'targetMinutes': targetMinutes,
    'doneMinutes': doneMinutes,
    'dueDate': dueDate?.toIso8601String(),
    'createdAt': createdAt.toIso8601String(),
  };

  factory LearningGoal.fromJson(Map<String, dynamic> json) => LearningGoal(
    id: json['id'] as String? ?? _newId('goal'),
    title: json['title'] as String? ?? '未命名目标',
    detail: json['detail'] as String? ?? '',
    targetMinutes: (json['targetMinutes'] as num?)?.toInt() ?? 300,
    doneMinutes: (json['doneMinutes'] as num?)?.toInt() ?? 0,
    dueDate: DateTime.tryParse(json['dueDate'] as String? ?? ''),
    createdAt:
        DateTime.tryParse(json['createdAt'] as String? ?? '') ?? DateTime.now(),
  );
}

class StudySlot {
  StudySlot({
    required this.id,
    required this.title,
    required this.weekday,
    required this.minuteOfDay,
    this.minutes = 45,
    this.enabled = true,
  });

  final String id;
  String title;
  int weekday;
  int minuteOfDay;
  int minutes;
  bool enabled;

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'weekday': weekday,
    'minuteOfDay': minuteOfDay,
    'minutes': minutes,
    'enabled': enabled,
  };

  factory StudySlot.fromJson(Map<String, dynamic> json) => StudySlot(
    id: json['id'] as String? ?? _newId('slot'),
    title: json['title'] as String? ?? '学习时段',
    weekday: (json['weekday'] as num?)?.toInt() ?? 1,
    minuteOfDay: (json['minuteOfDay'] as num?)?.toInt() ?? 20 * 60,
    minutes: (json['minutes'] as num?)?.toInt() ?? 45,
    enabled: json['enabled'] as bool? ?? true,
  );
}

String newEntityId(String prefix) => _newId(prefix);
