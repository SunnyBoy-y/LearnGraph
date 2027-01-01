import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'workspace.dart';
import 'desktop_storage.dart';

const desktopChannel = MethodChannel('learngraph/desktop');
const _startupBudget = Duration(minutes: 4);
final _webViewName = Platform.isMacOS ? 'WKWebView' : 'WebView2';

// Check the Vite entry files on disk before a cached response can hide damage.
void checkDesktopUi(Directory ui) {
  final html = File('${ui.path}/index.html').readAsStringSync();
  final scripts = RegExp(r'<script\b[^>]*\bsrc="/(assets/[A-Za-z0-9_.~-]+\.js)"');
  final styles = RegExp(r'<link\b[^>]*\bhref="/(assets/[A-Za-z0-9_.~-]+\.css)"');
  final entries = scripts.allMatches(html);
  if (entries.isEmpty) {
    throw StateError('index.html 缺少界面入口脚本，请完整解压或重新安装程序。');
  }
  for (final match in entries.followedBy(styles.allMatches(html))) {
    final asset = File('${ui.path}/${match[1]}');
    if (!asset.existsSync() || asset.lengthSync() == 0) {
      throw StateError('界面文件缺失或为空：${match[1]}。请完整解压或重新安装程序。');
    }
  }
}

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const DesktopApp());
}

class DesktopApp extends StatelessWidget {
  const DesktopApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'LearnGraph Desktop',
    debugShowCheckedModeBanner: false,
    locale: const Locale('zh', 'CN'),
    supportedLocales: const [Locale('zh', 'CN')],
    localizationsDelegates: GlobalMaterialLocalizations.delegates,
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff08745c)),
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Segoe UI'],
    ),
    home: const DesktopHome(),
  );
}

class DesktopHome extends StatefulWidget {
  const DesktopHome({super.key});

  @override
  State<DesktopHome> createState() => _DesktopHomeState();
}

class _DesktopHomeState extends State<DesktopHome> {
  Process? _host;
  String? _message, _logPath;
  String _phase = '';
  bool _starting = false;
  final _summary = <String>[];

  @override
  void initState() {
    super.initState();
    desktopChannel.setMethodCallHandler((call) async {
      if (call.method == 'workspaceClosed' && mounted) {
        await _stop();
        if (mounted) setState(() {});
      }
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _start());
  }

  Future<void> _stop() async {
    final host = _host;
    _host = null;
    if (host == null) return;
    unawaited(host.stdin.close().catchError((_) {}));
    try {
      await host.exitCode.timeout(const Duration(seconds: 8));
    } on TimeoutException {
      host.kill();
      await host.exitCode;
    }
  }

  Future<void> _closeView() async {
    try {
      await desktopChannel.invokeMethod<void>('closeWorkspace');
    } on MissingPluginException {
      // An unavailable native channel must not prevent stopping the host.
    } on PlatformException {
      // The native window may already be closing.
    }
  }

  Future<void> _start() async {
    if (!mounted || _starting) return;
    setState(() {
      _starting = true;
      _message = _logPath = null;
      _phase = '正在检查程序文件…';
      _summary.clear();
    });
    final clock = Stopwatch()..start();
    var lastProgress = Duration.zero;
    Duration remaining() => _startupBudget - (clock.elapsed - lastProgress);
    IOSink? sink;
    void record(String event) {
      final line = '[boot] ${clock.elapsedMilliseconds} ms  $event';
      _summary.add(line);
      sink?.writeln(line);
    }

    Future<void> closeLog() async {
      final log = sink;
      sink = null;
      try {
        await log?.close();
      } on FileSystemException {
        /* disk unavailable */
      }
    }

    Future<void>? cleanup;
    try {
      await _stop();
      final storage = DesktopStorage.resolve(
        executable: Platform.resolvedExecutable,
        localAppData: Platform.environment['LOCALAPPDATA'],
        applicationSupport:
            Platform.isMacOS && (Platform.environment['HOME'] ?? '').isNotEmpty
            ? '${Platform.environment['HOME']}/Library/Application Support'
            : null,
      );
      final rootPath = storage.root.path;
      final folder = File(Platform.resolvedExecutable).parent.path;
      // macOS seals Resources as data; keeping CPython out of Contents/MacOS
      // also stops codesign from mistaking its dylib folders for nested bundles.
      final bundle = Platform.isMacOS
          ? _joinPath(Directory(folder).parent.path, 'Resources/desktop-host')
          : _joinPath(folder, 'desktop-host');
      final python = Platform.isWindows
          ? _joinPath(bundle, 'python/python.exe')
          : _joinPath(bundle, 'python/bin/python3');
      final entry = _joinPath(bundle, 'desktop_host.py');
      await storage.prepare();
      final logfile = File(_joinPath(rootPath, 'startup.log'));
      if (await logfile.exists() && await logfile.length() > 1024 * 1024) {
        await logfile.rename(_joinPath(rootPath, 'startup.previous.log'));
      }
      await logfile.writeAsString(
        '${DateTime.now().toIso8601String()}\n',
        mode: FileMode.append,
      );
      _logPath = logfile.path;
      final log = logfile.openWrite(mode: FileMode.append);
      sink = log;
      unawaited(log.done.catchError((_) {}));
      final version = File(_joinPath(bundle, 'VERSION'));
      final label = version.existsSync()
          ? version.readAsStringSync().trim()
          : 'unknown';
      record(
        '$label ${storage.portable ? "portable" : "setup"} / ${Platform.operatingSystemVersion}',
      );
      for (final file in [
        python,
        entry,
        _joinPath(bundle, 'ui/index.html'),
        if (Platform.isWindows) _joinPath(bundle, 'python/python312.dll'),
      ]) {
        if (!File(file).existsSync()) {
          throw StateError(
            '缺少 ${File(file).uri.pathSegments.last}，请完整解压或重新安装程序。',
          );
        }
      }
      checkDesktopUi(Directory(_joinPath(bundle, 'ui')));
      if (!mounted) return;
      setState(() => _phase = '正在启动本地服务和 $_webViewName…');
      final host = await Process.start(
        python,
        [
          '-I',
          '-u',
          '-X',
          'utf8',
          if (Platform.isMacOS) ...['-X', 'faulthandler'],
          ...storage.pythonOptions,
          entry,
          rootPath,
          _joinPath(bundle, 'ui'),
          '--port',
          '0',
          if (storage.portable) '--portable',
        ],
        workingDirectory: bundle,
        environment: storage.environment,
      );
      if (!mounted) {
        await host.stdin.close();
        return;
      }
      _host = host;
      record('Python started');
      final ready = Completer<Uri>();
      String? hint;
      final drained = Completer<void>();
      final errors = host.stderr
          .transform(const Utf8Decoder(allowMalformed: true))
          .transform(const LineSplitter())
          .listen((line) {
            log.writeln(line);
            if (line.startsWith('[sqlite-layout] ') &&
                !ready.isCompleted &&
                mounted &&
                identical(host, _host)) {
              lastProgress = clock.elapsed;
              setState(() => _phase = '正在迁移并校验本地数据库…');
            }
            if (line.contains('SQLite migration paused; need') ||
                line.contains('database or disk is full')) {
              hint = '可用空间不足，数据库迁移已暂停。释放磁盘空间后重新启动即可继续。';
            }
            if (line.contains('Another LearnGraph Desktop instance')) {
              hint = '此工作区已打开，请切回原窗口，或稍后重试。';
            } else if (line.contains('DLL load failed') ||
                line.startsWith('ModuleNotFoundError:')) {
              hint = '本地服务依赖加载失败，请检查安全软件隔离记录并完整重装。';
            } else if (line.startsWith('PermissionError:')) {
              hint = '本地服务无法访问文件，请检查数据目录权限。';
            }
            if (RegExp(r'^\[boot\] \d+ ms  (imports|database|listening)$').hasMatch(line) &&
                !ready.isCompleted &&
                mounted &&
                identical(host, _host)) {
              _summary.add(line.replaceFirst('[boot]', '[python]'));
              if (line.endsWith('database'))
                setState(() => _phase = '正在准备本地数据库…');
              if (line.endsWith('imports'))
                setState(() => _phase = '正在加载本地服务…');
            }
          }, onDone: drained.complete);
      final output = host.stdout
          .transform(const Utf8Decoder(allowMalformed: true))
          .transform(const LineSplitter())
          .listen((line) async {
            if (line == '{"event":"quit-for-update"}' && identical(_host, host)) {
              await _closeView();
              await _stop();
              exit(0);
            }
            if (ready.isCompleted) return;
            final url = parseDesktopLaunchLine(line);
            if (url != null) ready.complete(url);
          });
      cleanup = host.exitCode.then((code) async {
        await drained.future.timeout(
          const Duration(milliseconds: 500),
          onTimeout: () {},
        );
        if (!ready.isCompleted) {
          ready.completeError(StateError(hint ?? '本地服务退出（代码 $code）。'));
        }
        if (mounted && identical(_host, host)) {
          record('backend exited: $code');
          if (!_starting) {
            _host = null;
            await _closeView();
            if (mounted) {
              setState(() => _message = '本地服务已退出（代码 $code），请重新打开本地工作区。');
            }
          } else {
            await _closeView();
          }
        }
        await output.cancel();
        await errors.cancel();
        await closeLog();
      });
      // Fail fast on either side; never expose a ticket before both are ready.
      late Uri launch;
      final startup = Future.wait<void>([
        ready.future.then((url) {
          launch = url;
          if (!identical(_host, host)) return;
          record('backend ready');
          if (mounted) setState(() => _phase = '正在准备工作区窗口…');
        }),
        desktopChannel.invokeMethod<void>('prepareWorkspace').then((_) {
          if (identical(_host, host)) record('$_webViewName ready');
        }),
      ], eagerError: true);
      while (true) {
        final result = await startup.timeout(remaining(), onTimeout: () {
          if (remaining() <= Duration.zero) {
            throw TimeoutException('Workspace startup timed out');
          }
          return <void>[];
        });
        if (result.isNotEmpty) break;
      }
      if (!mounted || !identical(host, _host)) return;
      setState(() => _phase = '正在加载工作区界面…');
      await desktopChannel
          .invokeMethod<void>('openWorkspace', {'url': launch.toString()})
          .timeout(remaining());
      if (identical(_host, host)) record('workspace visible');
    } catch (error) {
      if (mounted) {
        final reason = switch (error) {
          MissingPluginException _ => '桌面窗口接口不可用，请重新安装完整的应用。',
          PlatformException e => e.message ?? '工作区打开失败。',
          TimeoutException _ => '启动超时，最后阶段：$_phase',
          FileSystemException e =>
            '无法读写本地文件，请检查磁盘空间和目录权限（${e.osError?.errorCode}）。',
          ProcessException e when Platform.isMacOS && e.errorCode == 86 =>
            '内置 Python 与这台 Mac 的处理器架构不兼容（86）。请重新安装对应版本：Intel 选 x86_64，Apple 芯片选 arm64。',
          ProcessException e =>
            '无法运行内置 Python（${e.errorCode}），请检查程序文件与安全软件隔离记录。',
          StateError e => e.message,
          _ => '无法启动本地服务。',
        };
        record('failed: $reason');
        setState(() => _message = reason);
      }
      await _closeView();
      await _stop();
      await cleanup;
    } finally {
      if (cleanup == null) await closeLog();
      if (mounted) setState(() => _starting = false);
    }
  }

  @override
  void dispose() {
    desktopChannel.setMethodCallHandler(null);
    unawaited(_stop());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    body: Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              'LearnGraph Desktop',
              style: Theme.of(context).textTheme.headlineLarge,
            ),
            const SizedBox(height: 16),
            Text(
              _message ??
                  (_starting
                      ? _phase
                      : '${Platform.isMacOS ? 'macOS' : 'Windows'} 单用户工作区'),
              textAlign: TextAlign.center,
            ),
            if (_message != null) ...[
              const SizedBox(height: 12),
              if (_logPath != null)
                SelectableText('启动日志：$_logPath', textAlign: TextAlign.center),
              TextButton(
                onPressed: () async {
                  await Clipboard.setData(
                    ClipboardData(text: _summary.join('\n')),
                  );
                  if (context.mounted)
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(content: Text('已复制启动摘要，不包含工作区内容')),
                    );
                },
                child: const Text('复制启动摘要'),
              ),
            ],
            const SizedBox(height: 20),
            if (_starting)
              const CircularProgressIndicator()
            else
              FilledButton(onPressed: _start, child: const Text('打开本地工作区')),
          ],
        ),
      ),
    ),
  );
}

String _joinPath(String base, String child) =>
    '$base${Platform.pathSeparator}${child.replaceAll('/', Platform.pathSeparator)}';
