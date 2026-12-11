import 'dart:convert';

/// Accept only the startup ticket issued by the bundled local backend.
Uri? parseDesktopLaunchLine(String line) {
  try {
    final body = jsonDecode(line);
    final value = body is Map ? body['url'] : null;
    if (value is! String) return null;
    final uri = Uri.tryParse(value);
    if (uri == null || uri.scheme != 'http' ||
        uri.authority != '127.0.0.1:18762' || uri.hasQuery || uri.hasFragment ||
        !RegExp(r'^/__desktop/start/[a-zA-Z0-9_-]{43}$').hasMatch(uri.path)) {
      return null;
    }
    return uri;
  } on FormatException {
    return null;
  }
}
