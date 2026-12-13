import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'workspace.dart';
import 'desktop_storage.dart';

const desktopChannel = MethodChannel('learngraph/desktop');
const _startupBudget = Duration(minutes: 4);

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
  String? _message;
  bool _starting = false;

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
    unawaited(host.stdin.close());
    try {
      await host.exitCode.timeout(const Duration(seconds: 8));
    } on TimeoutException {
      host.kill();
      await host.exitCode;
    }
  }

  Future<void> _start() async {
    if (!mounted || _starting) return;
    setState(() {
      _starting = true;
      _message = null;
    });
    final startupClock = Stopwatch()..start();
    Duration remaining() => _startupBudget - startupClock.elapsed;
    IOSink? pendingLog;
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
      final root = storage.root;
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
      if (!File(python).existsSync() ||
          !File(entry).existsSync() ||
          !File(_joinPath(bundle, 'ui/index.html')).existsSync()) {
        throw StateError('缺少桌面运行文件，请完整解压发行包后启动。');
      }
      await storage.prepare();
      final rootPath = root.path;
      final logfile = File(_joinPath(rootPath, 'startup.log'));
      if (await logfile.exists() && await logfile.length() > 1024 * 1024) {
        await logfile.rename(_joinPath(rootPath, 'startup.previous.log'));
      }
      final log = logfile.openWrite(mode: FileMode.append);
      pendingLog = log;
      log.writeln(DateTime.now().toIso8601String());
      final host = await Process.start(
        python,
        [
          '-I',
          '-u',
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
        unawaited(host.stdin.close());
        return;
      }
      _host = host;
      final ready = Completer<Uri>();
      final errors = host.stderr
          .transform(const Utf8Decoder(allowMalformed: true))
          .listen(log.write);
      final output = host.stdout
          .transform(const Utf8Decoder(allowMalformed: true))
          .transform(const LineSplitter())
          .listen((line) {
            if (ready.isCompleted) return;
            final url = parseDesktopLaunchLine(line);
            if (url != null) ready.complete(url);
          });
      unawaited(
        host.exitCode.then((code) async {
          if (!ready.isCompleted)
            ready.completeError(StateError('本地服务退出（代码 $code）。'));
          if (mounted && identical(_host, host)) {
            _host = null;
            try {
              await desktopChannel.invokeMethod<void>('closeWorkspace');
            } on PlatformException {
              // The native window may already be closing.
            }
            if (mounted) {
              setState(() => _message = '本地服务已退出（代码 $code），请重新打开本地工作区。');
            }
          }
          await output.cancel();
          await errors.cancel();
          await log.close();
        }),
      );
      pendingLog = null;
      final url = await ready.future.timeout(remaining());
      if (!mounted) return;
      await desktopChannel
          .invokeMethod<void>('openWorkspace', {'url': url.toString()})
          .timeout(remaining());
    } catch (error) {
      await _stop();
      if (mounted) {
        final reason = switch (error) {
          PlatformException e => e.message ?? '工作区打开失败。',
          TimeoutException _ => '本地服务启动超时。',
          StateError e => e.message,
          _ => '无法启动本地服务。',
        };
        setState(() => _message = '$reason 详情见桌面数据目录的 startup.log。');
      }
    } finally {
      await pendingLog?.close();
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
      child: Padding(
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
                      ? '正在启动本地工作区…'
                      : '${Platform.isMacOS ? 'macOS' : 'Windows'} 单用户工作区'),
            ),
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
