import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

import 'settings.dart';

/// 对话上下文条目，供模型提示使用。
class ChatTurn {
  const ChatTurn(this.role, this.content);

  final String role;
  final String content;

  Map<String, String> toJson() => {'role': role, 'content': content};
}

enum ChatErrorKind { notConfigured, network, auth, server, cancelled, unknown }

class ChatException implements Exception {
  ChatException(this.kind, this.message);

  final ChatErrorKind kind;
  final String message;

  @override
  String toString() => message;
}

/// 一个请求的取消控制器。每个 streamChat 使用独立 HTTP client，互不重置。
class _RequestControl {
  final Completer<void> abort = Completer<void>();
  bool cancelled = false;
  bool timedOut = false;

  void cancel() {
    if (abort.isCompleted) return;
    cancelled = true;
    abort.complete();
  }

  void timeout() {
    if (abort.isCompleted) return;
    timedOut = true;
    abort.complete();
  }
}

/// OpenAI 兼容聊天客户端。
///
/// 只依赖标准 `/chat/completions` 与 `stream: true` 的 SSE 增量格式，
/// 因此可对接本地 Ollama、LM Studio、vLLM 或任意兼容网关。
class AiClient {
  AiClient(this.settings);

  AppSettings settings;
  final Set<_RequestControl> _active = <_RequestControl>{};
  final Set<http.Client> _clients = <http.Client>{};
  bool _disposed = false;

  /// 取消当前客户端的全部活动请求。各请求仍有独立 control/client。
  void cancel() {
    for (final request in List<_RequestControl>.of(_active)) {
      request.cancel();
    }
  }

  void dispose() {
    _disposed = true;
    cancel();
    for (final client in List<http.Client>.of(_clients)) {
      client.close();
    }
    _clients.clear();
  }

  Uri _modelsUri() {
    var base = settings.baseUrl.trim();
    if (base.endsWith('/')) base = base.substring(0, base.length - 1);
    return Uri.parse('$base/models');
  }

  http.Client _newClient() {
    if (_disposed) throw StateError('AiClient 已释放');
    final client = http.Client();
    _clients.add(client);
    return client;
  }

  void _closeClient(http.Client client) {
    _clients.remove(client);
    client.close();
  }

  /// 探测服务可用性并返回模型列表。失败时抛出 [ChatException]。
  Future<List<String>> listModels() async {
    final client = _newClient();
    try {
      final resp = await client
          .get(_modelsUri(), headers: _headers())
          .timeout(Duration(seconds: settings.requestTimeoutSeconds));
      if (resp.statusCode == 401 || resp.statusCode == 403) {
        throw ChatException(
          ChatErrorKind.auth,
          '模型服务拒绝了请求（HTTP ${resp.statusCode}），请检查 API Key。',
        );
      }
      if (resp.statusCode >= 400) {
        throw ChatException(
          ChatErrorKind.server,
          '模型服务返回 HTTP ${resp.statusCode}：${_shorten(resp.body)}',
        );
      }
      final decoded = jsonDecode(resp.body);
      final data = (decoded is Map && decoded['data'] is List)
          ? decoded['data'] as List
          : const [];
      return data
          .whereType<Map>()
          .map((e) => e['id']?.toString() ?? '')
          .where((e) => e.isNotEmpty)
          .toList();
    } on SocketException catch (e) {
      throw ChatException(
        ChatErrorKind.network,
        '无法连接模型服务：${e.message}。请确认地址与本地服务已启动。',
      );
    } on TimeoutException {
      throw ChatException(ChatErrorKind.network, '连接模型服务超时。');
    } on FormatException {
      throw ChatException(ChatErrorKind.server, '模型服务返回的不是合法 JSON。');
    } on http.ClientException catch (e) {
      throw ChatException(ChatErrorKind.network, 'HTTP 连接中断：${e.message}');
    } finally {
      _closeClient(client);
    }
  }

  Map<String, String> _headers() {
    final headers = <String, String>{
      'Content-Type': 'application/json; charset=utf-8',
      'Accept': settings.streamResponses
          ? 'text/event-stream'
          : 'application/json',
    };
    final key = settings.apiKey.trim();
    if (key.isNotEmpty) headers['Authorization'] = 'Bearer $key';
    return headers;
  }

  /// 流式对话。每个增量片段通过 [onDelta] 回调，返回完整文本。
  ///
  /// [cancel] 会取消当前实例的全部活动请求；不同请求使用独立 client，
  /// 一个请求开始或结束不会重置另一个请求的取消状态。
  Future<String> streamChat({
    required List<ChatTurn> messages,
    required void Function(String delta) onDelta,
    void Function(String reasoning)? onReasoning,
  }) async {
    final config = settings;
    if (!config.hasModelConfig) {
      throw ChatException(
        ChatErrorKind.notConfigured,
        '尚未配置模型服务，请到「设置 → 模型」填写服务地址与模型名称。',
      );
    }
    final control = _RequestControl();
    final client = _newClient();
    _active.add(control);
    Timer? timeoutTimer;
    final buffer = StringBuffer();
    try {
      final base = config.baseUrl.trim().replaceFirst(RegExp(r'/+$'), '');
      final request =
          http.AbortableRequest(
              'POST',
              Uri.parse('$base/chat/completions'),
              abortTrigger: control.abort.future,
            )
            ..headers.addAll({
              'Content-Type': 'application/json; charset=utf-8',
              'Accept': config.streamResponses
                  ? 'text/event-stream'
                  : 'application/json',
              if (config.apiKey.trim().isNotEmpty)
                'Authorization': 'Bearer ${config.apiKey.trim()}',
            })
            ..body = jsonEncode(<String, dynamic>{
              'model': config.model.trim(),
              'messages': messages.map((m) => m.toJson()).toList(),
              'stream': config.streamResponses,
            });
      timeoutTimer = Timer(
        Duration(seconds: config.requestTimeoutSeconds),
        control.timeout,
      );
      final response = await client.send(request);
      if (response.statusCode == 401 || response.statusCode == 403) {
        throw ChatException(
          ChatErrorKind.auth,
          '鉴权失败（HTTP ${response.statusCode}），请检查 API Key。',
        );
      }
      if (response.statusCode >= 400) {
        final detail = await response.stream.bytesToString();
        throw ChatException(
          ChatErrorKind.server,
          '模型服务返回 HTTP ${response.statusCode}：${_shorten(detail)}',
        );
      }
      final contentType = response.headers['content-type']?.toLowerCase() ?? '';
      if (!config.streamResponses ||
          contentType.startsWith('application/json')) {
        final body = await response.stream.bytesToString();
        final text = _extractFull(body);
        if (text.isEmpty)
          throw ChatException(ChatErrorKind.server, '模型返回了空内容。');
        onDelta(text);
        return text;
      }

      // LineSplitter 处理任意 TCP 分块；事件解析器再合并同一 SSE event 的 data 行。
      final eventData = <String>[];
      await for (final line
          in response.stream
              .transform(utf8.decoder)
              .transform(const LineSplitter())) {
        if (control.cancelled)
          throw ChatException(ChatErrorKind.cancelled, '已取消本次生成。');
        if (line.isEmpty) {
          if (_consumeEvent(eventData, buffer, onDelta, onReasoning)) break;
          eventData.clear();
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:'))
          eventData.add(line.substring(5).trimLeft());
      }
      if (eventData.isNotEmpty)
        _consumeEvent(eventData, buffer, onDelta, onReasoning);
      if (control.cancelled)
        throw ChatException(ChatErrorKind.cancelled, '已取消本次生成。');
      if (buffer.isEmpty)
        throw ChatException(ChatErrorKind.server, '模型没有返回任何内容，请检查模型名称是否正确。');
      return buffer.toString();
    } on ChatException {
      rethrow;
    } on FormatException {
      throw ChatException(ChatErrorKind.server, '模型服务返回了格式异常的响应。');
    } on http.RequestAbortedException {
      if (control.cancelled)
        throw ChatException(ChatErrorKind.cancelled, '已取消本次生成。');
      if (control.timedOut)
        throw ChatException(
          ChatErrorKind.network,
          '等待模型响应超时（${settings.requestTimeoutSeconds} 秒）。',
        );
      throw ChatException(ChatErrorKind.network, '模型请求被中断。');
    } on SocketException catch (e) {
      throw ChatException(ChatErrorKind.network, '连接模型服务失败：${e.message}。');
    } on TimeoutException {
      throw ChatException(
        ChatErrorKind.network,
        '等待模型响应超时（${settings.requestTimeoutSeconds} 秒）。',
      );
    } on http.ClientException catch (e) {
      if (control.cancelled)
        throw ChatException(ChatErrorKind.cancelled, '已取消本次生成。');
      if (control.timedOut)
        throw ChatException(
          ChatErrorKind.network,
          '等待模型响应超时（${settings.requestTimeoutSeconds} 秒）。',
        );
      throw ChatException(ChatErrorKind.network, 'HTTP 连接中断：${e.message}');
    } finally {
      timeoutTimer?.cancel();
      _active.remove(control);
      _closeClient(client);
    }
  }

  bool _consumeEvent(
    List<String> data,
    StringBuffer buffer,
    void Function(String) onDelta,
    void Function(String)? onReasoning,
  ) {
    if (data.isEmpty) return false;
    final payload = data.join('\n').trim();
    if (payload == '[DONE]') return true;
    final delta = _extractDelta(payload, onReasoning);
    if (delta != null && delta.isNotEmpty) {
      buffer.write(delta);
      onDelta(delta);
    }
    return false;
  }

  String? _extractDelta(String data, void Function(String)? onReasoning) {
    try {
      final json = jsonDecode(data);
      if (json is! Map) throw const FormatException('SSE data 必须为对象');
      if (json['error'] != null) {
        final error = json['error'];
        final detail = error is Map ? error['message'] : error;
        throw ChatException(
          ChatErrorKind.server,
          '模型服务报错：${_shorten(detail.toString())}',
        );
      }
      final choices = json['choices'];
      if (choices is! List || choices.isEmpty || choices.first is! Map)
        return null;
      final first = choices.first as Map;
      final delta = first['delta'];
      if (delta is Map) {
        final reasoning = delta['reasoning_content'];
        if (reasoning is String && reasoning.isNotEmpty)
          onReasoning?.call(reasoning);
        final content = delta['content'];
        if (content is String) return content;
        return null;
      }
      final message = first['message'];
      if (message is Map && message['content'] is String)
        return message['content'] as String;
      return null;
    } on FormatException {
      throw ChatException(ChatErrorKind.server, '模型服务返回了格式异常的 SSE 事件。');
    }
  }

  String _extractFull(String body) {
    try {
      final json = jsonDecode(body);
      if (json is Map && json['choices'] is List) {
        final choices = json['choices'] as List;
        if (choices.isNotEmpty && choices.first is Map) {
          final first = choices.first as Map;
          final message = first['message'];
          if (message is Map && message['content'] is String)
            return message['content'] as String;
          if (first['text'] is String) return first['text'] as String;
        }
      }
    } on FormatException {
      // 统一转为空内容错误。
    }
    return '';
  }

  String _shorten(String text) {
    final flat = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    return flat.length <= 200 ? flat : '${flat.substring(0, 200)}…';
  }
}
