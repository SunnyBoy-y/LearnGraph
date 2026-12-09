import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:learngraph_desktop/core/ai_client.dart';
import 'package:learngraph_desktop/core/settings.dart';

void main() {
  late HttpServer server;
  AiClient? client;

  Future<AiClient> start(
    Future<void> Function(HttpRequest) handler, {
    bool streaming = true,
    int timeout = 5,
  }) async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      try {
        await handler(request);
      } on SocketException {
        // 取消/超时会主动关闭客户端连接。
      } on HttpException {
        // 服务端在连接关闭后写入的可预期结果。
      }
    });
    client = AiClient(
      AppSettings(
        baseUrl: 'http://127.0.0.1:${server.port}/v1',
        model: 'fixture-model',
        streamResponses: streaming,
        requestTimeoutSeconds: timeout,
      ),
    );
    return client!;
  }

  Future<String> generate(
    AiClient ai, {
    void Function(String)? onDelta,
    void Function(String)? onReasoning,
  }) => ai.streamChat(
    messages: const [ChatTurn('user', 'fixture')],
    onDelta: onDelta ?? (_) {},
    onReasoning: onReasoning,
  );

  TypeMatcher<ChatException> kind(ChatErrorKind expected) =>
      isA<ChatException>().having((error) => error.kind, 'kind', expected);

  tearDown(() async {
    client?.dispose();
    await server.close(force: true);
    client = null;
  });

  test('SSE任意UTF8字节分块、多data行、注释、CRLF与DONE', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      expect(request.uri.path, '/v1/chat/completions');
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
        charset: 'utf-8',
      );
      const body =
          ': heartbeat\r\n\r\n'
          'event: message\r\n'
          'data: {"choices":[{"delta":\r\n'
          'data: {"content":"你好","reasoning_content":"推理"}}]}\r\n\r\n'
          'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n'
          'data: [DONE]\n\n'
          'data: {"choices":[{"delta":{"content":"不应显示"}}]}\n\n';
      for (final byte in utf8.encode(body)) {
        request.response.add([byte]);
        await request.response.flush();
      }
      await request.response.close();
    });
    final deltas = <String>[];
    final reasoning = <String>[];
    expect(
      await generate(ai, onDelta: deltas.add, onReasoning: reasoning.add),
      '你好世界',
    );
    expect(deltas, ['你好', '世界']);
    expect(reasoning, ['推理']);
  });

  test('最后一条事件省略结尾空行也完成解析', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
        charset: 'utf-8',
      );
      request.response.write('data: {"choices":[{"delta":{"content":"尾段"}}]}');
      await request.response.close();
    });
    expect(await generate(ai), '尾段');
  });

  test('非流式JSON保持中文且请求体含stream=false', () async {
    final ai = await start((request) async {
      final payload =
          jsonDecode(await utf8.decoder.bind(request).join()) as Map;
      expect(payload['stream'], isFalse);
      expect(payload['model'], 'fixture-model');
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'choices': [
            {
              'message': {'content': '完整中文'},
            },
          ],
        }),
      );
      await request.response.close();
    }, streaming: false);
    expect(await generate(ai), '完整中文');
  });

  test('流式请求遇到application/json按完整响应读取', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        '{"choices":[{"message":{"content":"fallback"}}]}',
      );
      await request.response.close();
    });
    expect(await generate(ai), 'fallback');
  });

  test('HTTP 401和403归类鉴权错误', () async {
    var code = 401;
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.statusCode = code;
      request.response.write('bad token');
      await request.response.close();
    });
    await expectLater(generate(ai), throwsA(kind(ChatErrorKind.auth)));
    code = 403;
    await expectLater(generate(ai), throwsA(kind(ChatErrorKind.auth)));
  });

  test('HTTP 429/500保留状态码和错误详情', () async {
    var code = 429;
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.statusCode = code;
      request.response.write('fixture error detail');
      await request.response.close();
    });
    for (code in [429, 500]) {
      await expectLater(
        generate(ai),
        throwsA(
          kind(ChatErrorKind.server).having(
            (e) => e.message,
            'message',
            allOf(contains('$code'), contains('fixture error detail')),
          ),
        ),
      );
    }
  });

  test('响应头已返回但流式body静默时仍超时', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      request.response.write(': headers-ready\n\n');
      await request.response.flush();
    }, timeout: 1);
    final watch = Stopwatch()..start();
    await expectLater(
      generate(ai),
      throwsA(
        kind(ChatErrorKind.network).having(
          (e) => e.message,
          'message',
          contains('超时'),
        ),
      ),
    );
    expect(watch.elapsed, lessThan(const Duration(seconds: 4)));
  });

  test('等待响应头时也受整个请求超时控制', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      // 保持连接且不发送响应头。
    }, timeout: 1);
    await expectLater(
      generate(ai).timeout(const Duration(seconds: 4)),
      throwsA(kind(ChatErrorKind.network)),
    );
  });

  test('非流式body静默也触发超时', () async {
    final ai = await start(
      (request) async {
        await request.drain<void>();
        request.response.headers.contentType = ContentType.json;
        request.response.write('{"choices":');
        await request.response.flush();
      },
      timeout: 1,
      streaming: false,
    );
    await expectLater(
      generate(ai).timeout(const Duration(seconds: 4)),
      throwsA(kind(ChatErrorKind.network)),
    );
  });

  test('静默流立即取消，下一请求仍可正常完成', () async {
    final received = Completer<void>();
    var call = 0;
    final ai = await start((request) async {
      await request.drain<void>();
      call++;
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      if (call == 1) {
        request.response.write(': ready\n\n');
        await request.response.flush();
        received.complete();
        return;
      }
      request.response.write(
        'data: {"choices":[{"delta":{"content":"second"}}]}\n\ndata: [DONE]\n\n',
      );
      await request.response.close();
    });
    final pending = generate(ai);
    final assertion = expectLater(
      pending,
      throwsA(kind(ChatErrorKind.cancelled)),
    );
    await received.future;
    ai.cancel();
    await assertion.timeout(const Duration(seconds: 2));
    expect(await generate(ai), 'second');
  });

  test('并发生成互不重置，cancel取消所有活动生成', () async {
    final ready = Completer<void>();
    var received = 0;
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      request.response.write(': ready\n\n');
      await request.response.flush();
      received++;
      if (received == 2) ready.complete();
    });
    final assertions = [
      expectLater(generate(ai), throwsA(kind(ChatErrorKind.cancelled))),
      expectLater(generate(ai), throwsA(kind(ChatErrorKind.cancelled))),
    ];
    await ready.future;
    ai.cancel();
    await Future.wait(assertions).timeout(const Duration(seconds: 2));
  });

  test('SSE error消息即使已有文本也不伪装成功', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      request.response.write(
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
        'data: {"error":{"message":"fixture stream error"}}\n\n',
      );
      await request.response.close();
    });
    await expectLater(
      generate(ai),
      throwsA(
        kind(ChatErrorKind.server).having(
          (e) => e.message,
          'message',
          contains('fixture stream error'),
        ),
      ),
    );
  });

  test('损坏SSE事件返回明确服务错误', () async {
    final ai = await start((request) async {
      await request.drain<void>();
      request.response.write('data: {broken}\n\n');
      await request.response.close();
    });
    await expectLater(generate(ai), throwsA(kind(ChatErrorKind.server)));
  });

  test('listModels连通性解析及ClientException归类', () async {
    final ai = await start((request) async {
      expect(request.uri.path, '/v1/models');
      request.response.headers.contentType = ContentType.json;
      request.response.write('{"data":[{"id":"fixture"},{"id":""}]}');
      await request.response.close();
    });
    expect(await ai.listModels(), ['fixture']);
    await server.close(force: true);
    await expectLater(ai.listModels(), throwsA(kind(ChatErrorKind.network)));
  });
}
