import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import 'data/demo_desk.dart';
import 'desk_scope.dart';
import 'router.dart';
import 'theme/dealer_theme.dart';

void main() {
  runApp(const DrevvyDeskApp());
}

class DrevvyDeskApp extends StatefulWidget {
  const DrevvyDeskApp({super.key, this.desk, this.releaseMode});

  final DealerDesk? desk;
  final bool? releaseMode;

  @override
  State<DrevvyDeskApp> createState() => _DrevvyDeskAppState();
}

class _DrevvyDeskAppState extends State<DrevvyDeskApp> {
  late final DealerDesk desk;
  late final GoRouter router;
  late final bool _ownsDesk;
  var _themeMode = ThemeMode.dark;

  @override
  void initState() {
    super.initState();
    _ownsDesk = widget.desk == null;
    desk = widget.desk ?? DealerDesk();
    router = buildDeskRouter(desk, releaseMode: widget.releaseMode);
  }

  @override
  void dispose() {
    router.dispose();
    if (_ownsDesk) desk.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return DeskScope(
      desk: desk,
      child: DealerThemeController(
        mode: _themeMode,
        setMode: (mode) => setState(() => _themeMode = mode),
        child: MaterialApp.router(
          title: 'Drevvy Desk',
          debugShowCheckedModeBanner: false,
          theme: dealerTheme(brightness: Brightness.light),
          darkTheme: dealerTheme(),
          themeMode: _themeMode,
          routerConfig: router,
        ),
      ),
    );
  }
}
