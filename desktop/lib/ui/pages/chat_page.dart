import 'package:material_ui/material_ui.dart';

import '../../core/ai_client.dart';
import '../../core/app_state.dart';
import '../../core/models.dart';
import '../theme.dart';

/// 学习对话页：左列会话列表，右侧流式对话区。
class ChatPage extends StatefulWidget {
  const ChatPage({super.key, required this.state});

  final AppState state;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  final _input = TextEditingController();
  final _scroll = ScrollController();
  final _inputFocus = FocusNode();
  bool _sending = false;
  String _streamingText = '';
  String? _error;
  String? _sendingSessionId;
  int _requestEpoch = 0;

  AppState get state => widget.state;

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    _inputFocus.dispose();
    super.dispose();
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      _scroll.animateTo(
        _scroll.position.maxScrollExtent,
        duration: const Duration(milliseconds: 160),
        curve: Curves.easeOut,
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final store = state.store;
    final session = state.activeSession;

    return Scaffold(
      appBar: AppBar(
        title: const Text('学习对话'),
        actions: [
          IconButton(
            tooltip: '新建对话',
            onPressed: () {
              state.startSession(graphId: state.activeGraph?.id);
              setState(() {});
            },
            icon: const Icon(Icons.add_comment_outlined),
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: Row(
        children: [
          SizedBox(
            width: 240,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                  child: SectionHeader(
                    title: '会话',
                    subtitle: '${store.sessions.length} 个',
                  ),
                ),
                Expanded(
                  child: store.sessions.isEmpty
                      ? const Center(
                          child: Text('暂无会话', style: TextStyle(fontSize: 12)),
                        )
                      : ListView.builder(
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                          itemCount: store.sessions.length,
                          itemBuilder: (context, i) {
                            final s = store.sessions[i];
                            final active = s.id == state.activeSessionId;
                            return ListTile(
                              selected: active,
                              selectedTileColor: Theme.of(context)
                                  .colorScheme
                                  .primaryContainer
                                  .withValues(alpha: 0.5),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(8),
                              ),
                              title: Text(
                                s.title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              subtitle: Text(
                                '${s.messages.length} 条 · ${_shortTime(s.updatedAt)}',
                              ),
                              trailing: IconButton(
                                icon: const Icon(Icons.close, size: 15),
                                tooltip: '删除会话',
                                onPressed: () {
                                  if (_sendingSessionId == s.id) {
                                    _cancelCurrentRequest();
                                  }
                                  store.deleteSession(s.id);
                                  if (state.activeSessionId == s.id) {
                                    state.activeSessionId =
                                        store.sessions.firstOrNull?.id;
                                  }
                                  setState(() {});
                                },
                              ),
                              onTap: () =>
                                  setState(() => state.activeSessionId = s.id),
                            );
                          },
                        ),
                ),
              ],
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            child: session == null
                ? EmptyState(
                    icon: Icons.forum_outlined,
                    title: '开始一次学习对话',
                    hint: '对话会自动带上当前图谱与相关记忆，帮助你围绕知识点深入。',
                    action: FilledButton.icon(
                      onPressed: () {
                        state.startSession(graphId: state.activeGraph?.id);
                        setState(() {});
                      },
                      icon: const Icon(Icons.add),
                      label: const Text('新建对话'),
                    ),
                  )
                : Column(
                    children: [
                      _SessionHeader(
                        session: session,
                        graphTitle: state.store
                            .graphById(session.graphId)
                            ?.title,
                        nodeTitle: state
                            .nodeById(session.graphId, session.nodeId)
                            ?.title,
                      ),
                      const Divider(),
                      Expanded(child: _buildMessageList(session)),
                      if (_error != null)
                        Container(
                          width: double.infinity,
                          color: Theme.of(context).colorScheme.errorContainer,
                          padding: const EdgeInsets.symmetric(
                            horizontal: 16,
                            vertical: 10,
                          ),
                          child: Row(
                            children: [
                              Icon(
                                Icons.error_outline,
                                size: 16,
                                color: Theme.of(context)
                                    .colorScheme
                                    .onErrorContainer,
                              ),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Text(
                                  _error!,
                                  style: TextStyle(
                                    color: Theme.of(context)
                                        .colorScheme
                                        .onErrorContainer,
                                  ),
                                ),
                              ),
                              IconButton(
                                icon: const Icon(Icons.close, size: 15),
                                onPressed: () => setState(() => _error = null),
                              ),
                            ],
                          ),
                        ),
                      _buildComposer(session),
                    ],
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildMessageList(ChatSession session) {
    final items = <Widget>[];
    for (final m in session.messages) {
      items.add(_MessageBubble(message: m));
    }
    if (_sending &&
        _sendingSessionId == session.id &&
        _streamingText.isNotEmpty) {
      items.add(
        _MessageBubble(
          message: ChatMessage(
            id: 'streaming',
            role: MessageRole.assistant,
            content: _streamingText,
          ),
          streaming: true,
        ),
      );
    } else if (_sending && _sendingSessionId == session.id) {
      items.add(
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 20, vertical: 12),
          child: Row(
            children: [
              SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              SizedBox(width: 10),
              Text('正在生成…', style: TextStyle(fontSize: 12)),
            ],
          ),
        ),
      );
    }
    if (items.isEmpty) {
      return const EmptyState(
        icon: Icons.waving_hand_outlined,
        title: '问点什么吧',
        hint: '例如：用三步解释这个概念，并给一个我能立刻动手的例子。',
      );
    }
    return ListView(
      controller: _scroll,
      padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 16),
      children: items,
    );
  }

  Widget _buildComposer(ChatSession session) {
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.surfaceContainerLow,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 12, 18, 16),
        child: Column(
          children: [
            TextField(
              controller: _input,
              focusNode: _inputFocus,
              minLines: 1,
              maxLines: 6,
              readOnly: _sending,
              textInputAction: TextInputAction.send,
              onSubmitted: (_) => _send(session),
              decoration: InputDecoration(
                hintText: '输入问题，Enter 发送，Shift+Enter 换行',
                filled: true,
                fillColor: theme.colorScheme.surface,
                suffixIcon: Padding(
                  padding: const EdgeInsets.all(6),
                  child: _sending
                      ? IconButton(
                          tooltip: '停止生成',
                          onPressed: _cancelCurrentRequest,
                          icon: const Icon(Icons.stop_circle_outlined),
                        )
                      : IconButton(
                          tooltip: '发送',
                          onPressed: () => _send(session),
                          icon: const Icon(Icons.send),
                        ),
                ),
              ),
            ),
            const SizedBox(height: 6),
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  state.settings.hasModelConfig
                      ? '模型：${state.settings.model}'
                      : '未配置模型，前往设置填写服务地址与模型',
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: theme.colorScheme.outline,
                  ),
                ),
                if (session.messages.isNotEmpty)
                  TextButton.icon(
                    onPressed: () => _saveToMemory(session),
                    icon: const Icon(Icons.save_outlined, size: 16),
                    label: const Text('把要点存入记忆'),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  void _cancelCurrentRequest() {
    _requestEpoch++;
    state.ai.cancel();
    if (!mounted) return;
    setState(() {
      _sending = false;
      _sendingSessionId = null;
      _streamingText = '';
      _error = null;
    });
  }

  Future<void> _send(ChatSession session) async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;

    final requestEpoch = ++_requestEpoch;
    final revision = state.dataRevision;
    final userMessage = ChatMessage(
      id: newEntityId('msg'),
      role: MessageRole.user,
      content: text,
    );
    state.store.appendMessage(session, userMessage);
    _input.clear();
    setState(() {
      _sending = true;
      _sendingSessionId = session.id;
      _streamingText = '';
      _error = null;
    });
    _scrollToBottom();

    try {
      final contextTurns = state.buildContext(session, text);
      final reply = await state.ai.streamChat(
        messages: contextTurns,
        onDelta: (delta) {
          if (!mounted || requestEpoch != _requestEpoch || !_sending) return;
          setState(() => _streamingText += delta);
          _scrollToBottom();
        },
      );
      if (!mounted || requestEpoch != _requestEpoch) return;
      if (state.dataRevision != revision ||
          state.store.sessionById(session.id) != session) {
        return;
      }
      state.store.appendMessage(
        session,
        ChatMessage(
          id: newEntityId('msg'),
          role: MessageRole.assistant,
          content: reply,
          model: state.settings.model,
        ),
      );
      _scrollToBottom();
    } on ChatException catch (e) {
      if (!mounted || requestEpoch != _requestEpoch) return;
      setState(() => _error = e.message);
      if (e.kind == ChatErrorKind.notConfigured) {
        state.setPage(8);
      }
    } catch (e) {
      if (!mounted || requestEpoch != _requestEpoch) return;
      setState(() => _error = '生成失败：$e');
    } finally {
      if (mounted && requestEpoch == _requestEpoch) {
        setState(() {
          _sending = false;
          _sendingSessionId = null;
          _streamingText = '';
        });
      }
    }
  }

  Future<void> _saveToMemory(ChatSession session) async {
    final lastAssistant = session.messages.reversed
        .where(
          (m) =>
              m.role == MessageRole.assistant &&
              !m.error &&
              m.content.trim().isNotEmpty,
        )
        .firstOrNull;
    if (lastAssistant == null) return;
    final content = lastAssistant.content.length > 400
        ? lastAssistant.content.substring(0, 400)
        : lastAssistant.content;
    state.store.addMemory(
      content,
      source: '对话：${session.title}',
      tags: [session.title],
    );
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('已存入记忆，下次对话会自动引用。')));
  }

  String _shortTime(DateTime t) {
    final now = DateTime.now();
    if (t.year == now.year && t.month == now.month && t.day == now.day) {
      return '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
    }
    return '${t.month}/${t.day}';
  }
}

class _SessionHeader extends StatelessWidget {
  const _SessionHeader({
    required this.session,
    this.graphTitle,
    this.nodeTitle,
  });

  final ChatSession session;
  final String? graphTitle;
  final String? nodeTitle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(22, 12, 22, 12),
      child: Row(
        children: [
          Icon(
            Icons.chat_bubble_outline,
            size: 18,
            color: theme.colorScheme.primary,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              session.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.titleSmall?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          if (nodeTitle != null)
            Chip(
              label: Text(nodeTitle!, style: const TextStyle(fontSize: 11)),
              visualDensity: VisualDensity.compact,
              avatar: const Icon(Icons.adjust, size: 13),
            )
          else if (graphTitle != null)
            Chip(
              label: Text(graphTitle!, style: const TextStyle(fontSize: 11)),
              visualDensity: VisualDensity.compact,
              avatar: const Icon(Icons.hub, size: 13),
            ),
        ],
      ),
    );
  }
}

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({required this.message, this.streaming = false});

  final ChatMessage message;
  final bool streaming;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isUser = message.role == MessageRole.user;
    final bg = isUser
        ? theme.colorScheme.primaryContainer
        : theme.colorScheme.surfaceContainerHigh;
    final fg = isUser
        ? theme.colorScheme.onPrimaryContainer
        : theme.colorScheme.onSurface;

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: isUser
            ? MainAxisAlignment.end
            : MainAxisAlignment.start,
        children: [
          if (!isUser) ...[
            CircleAvatar(
              radius: 14,
              backgroundColor: theme.colorScheme.primary,
              child: Icon(
                Icons.auto_awesome,
                size: 14,
                color: theme.colorScheme.onPrimary,
              ),
            ),
            const SizedBox(width: 10),
          ],
          Flexible(
            child: Container(
              constraints: const BoxConstraints(maxWidth: 760),
              decoration: BoxDecoration(
                color: bg,
                borderRadius: BorderRadius.circular(12),
              ),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SelectableText(
                    message.content.isEmpty && streaming
                        ? '…'
                        : message.content,
                    style: TextStyle(color: fg, height: 1.55),
                  ),
                  if (!streaming && message.model.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        message.model,
                        style: theme.textTheme.labelSmall?.copyWith(
                          color: theme.colorScheme.outline,
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
