import 'dart:io';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'workspace.dart';

const desktopChannel = MethodChannel('learngraph/desktop');

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(LearnGraphDesktop(settings: WorkspaceSettings.forUser()));
}

class LearnGraphDesktop extends StatelessWidget {
  const LearnGraphDesktop({super.key, required this.settings});
  final WorkspaceSettings settings;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'LearnGraph',
    debugShowCheckedModeBanner: false,
    locale: const Locale('zh', 'CN'),
    supportedLocales: const [Locale('zh', 'CN')],
    localizationsDelegates: GlobalMaterialLocalizations.delegates,
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff08745c)),
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Segoe UI'],
      useMaterial3: true,
    ),
    home: ConnectionPage(settings: settings),
  );
}

class ConnectionPage extends StatefulWidget {
  const ConnectionPage({super.key, required this.settings});
  final WorkspaceSettings settings;

  @override
  State<ConnectionPage> createState() => _ConnectionPageState();
}

class _ConnectionPageState extends State<ConnectionPage> {
  final _address = TextEditingController(text: defaultWorkspace);
  final _addressFocus = FocusNode();
  bool _busy = true;
  String? _error;
  String? _notice;

  @override
  void initState() {
    super.initState();
    desktopChannel.setMethodCallHandler((call) async {
      if (call.method == 'workspaceClosed' && mounted) {
        setState(() => _busy = false);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _addressFocus.requestFocus();
        });
      }
    });
    _restore();
  }

  Future<void> _restore() async {
    final saved = await widget.settings.load();
    if (!mounted) return;
    setState(() => _busy = false);
    if (saved != null) {
      _address.text = saved;
      await _connect();
    }
  }

  Future<void> _connect() async {
    if (_busy) return;
    late final String origin;
    try {
      origin = workspaceOrigin(_address.text);
    } on FormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    setState(() {
      _error = null;
      _notice = null;
      _busy = true;
    });
    try {
      await desktopChannel.invokeMethod<void>('openWorkspace', {'url': origin});
      try {
        await widget.settings.save(origin);
      } on FileSystemException {
        if (mounted) setState(() => _notice = '工作区已打开。本次服务地址未能保存到用户目录。');
      }
    } on PlatformException catch (e) {
      if (mounted) {
        setState(() => _error = e.message ?? '连接失败，请检查服务地址并重试。');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    desktopChannel.setMethodCallHandler(null);
    _addressFocus.dispose();
    _address.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(32),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 480),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  'LearnGraph',
                  style: theme.textTheme.headlineLarge?.copyWith(
                    fontWeight: FontWeight.bold,
                  ),
                ),
                const SizedBox(height: 12),
                const Text('连接已部署的 LearnGraph，在工作区中继续学习。'),
                const SizedBox(height: 28),
                TextField(
                  controller: _address,
                  focusNode: _addressFocus,
                  enabled: !_busy,
                  autofocus: true,
                  keyboardType: TextInputType.url,
                  onSubmitted: (_) => _connect(),
                  decoration: const InputDecoration(
                    labelText: '服务地址',
                    hintText: defaultWorkspace,
                    border: OutlineInputBorder(),
                  ),
                ),
                if (_error != null || _notice != null) ...[
                  const SizedBox(height: 12),
                  Semantics(
                    liveRegion: true,
                    child: SelectableText(
                      _error ?? _notice!,
                      style: TextStyle(
                        color: _error == null ? null : theme.colorScheme.error,
                      ),
                    ),
                  ),
                ],
                const SizedBox(height: 20),
                FilledButton(
                  onPressed: _busy ? null : _connect,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 10),
                    child: Text(_busy ? '正在连接…' : '打开工作区'),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
