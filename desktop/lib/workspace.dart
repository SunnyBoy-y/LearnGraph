import 'dart:convert';

/// Accept only the startup ticket issued by the bundled local backend.
Uri? parseDesktopLaunchLine(String line) {
  try {
    final body = jsonDecode(line);
    final value = body is Map ? body['url'] : null;
    if (value is! String) return null;
    final uri = Uri.tryParse(value);
    if (uri == null || uri.scheme != 'http' ||
        uri.host != '127.0.0.1' || !uri.hasPort || uri.port < 1 || uri.port > 65535 ||
        uri.authority != '127.0.0.1:${uri.port}' || uri.hasQuery || uri.hasFragment ||
        !RegExp(r'^/__desktop/start/[a-zA-Z0-9_-]{43}$').hasMatch(uri.path)) {
      return null;
    }
    if (value != 'http://127.0.0.1:${uri.port}${uri.path}') return null;
    return uri;
  } on FormatException {
    return null;
  }
}
