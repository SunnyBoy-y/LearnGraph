import 'dart:io';

import 'package:material_ui/material_ui.dart';

import 'core/app_paths.dart';
import 'core/app_state.dart';
import 'core/local_store.dart';
import 'core/settings.dart';
import 'ui/shell.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const LearnGraphBootstrap());
}

/// 启动引导：先初始化 exe 同级数据目录，读取配置与数据，再进入界面。
///
/// 任何一步失败都展示可读的错误页，而不是白屏——这对于绿色分发的桌面应用
/// 很重要，用户需要知道是权限问题还是磁盘问题。
class LearnGraphBootstrap extends StatefulWidget {
  const LearnGraphBootstrap({super.key});

  @override
  State<LearnGraphBootstrap> createState() => _LearnGraphBootstrapState();
}

class _LearnGraphBootstrapState extends State<LearnGraphBootstrap> {
  AppState? _state;
  String? _error;

  @override
  void initState() {
    super.initState();
    _bootstrap();
  }

  void _bootstrap() {
    try {
      final paths = AppPaths.initialize();
      final store = LocalStore(paths)..load();
      final settings = SettingsStore(paths).load();
      final state = AppState(paths: paths, store: store, settings: settings);
      state.startupNotice = store.lastRecoveryNotice;
      setState(() {
        _state = state;
        _error = null;
      });
    } on FileSystemException catch (e) {
      setState(() => _error = '无法创建数据目录：${e.message}\n路径：${e.path}');
    } on Exception catch (e) {
      setState(() => _error = '启动失败：$e');
    }
  }

  @override
  void dispose() {
    _state?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final error = _error;
    if (error != null) {
      return MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: ThemeData(
          colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF08745C)),
        ),
        home: Scaffold(
          body: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 520),
              child: Padding(
                padding: const EdgeInsets.all(32),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Icon(Icons.error_outline, size: 40),
                    const SizedBox(height: 16),
                    const Text(
                      'LearnGraph 无法启动',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 12),
                    SelectableText(error, textAlign: TextAlign.center),
                    const SizedBox(height: 20),
                    FilledButton.icon(
                      onPressed: _bootstrap,
                      icon: const Icon(Icons.refresh),
                      label: const Text('重试'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    }

    final state = _state;
    if (state == null) {
      return const MaterialApp(
        debugShowCheckedModeBanner: false,
        home: Scaffold(body: Center(child: CircularProgressIndicator())),
      );
    }
    return LearnGraphApp(state: state);
  }
}
