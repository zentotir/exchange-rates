import 'dart:convert';
import 'dart:developer' as developer;

import 'package:exchange_rates/myfin_cities.dart';
import 'package:exchange_rates/primary_currencies.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

/// Лучший банковский курс (myfin): BYN за [CurrencyMeta.multiplier] единиц валюты.
class BankCurrencyRate {
  const BankCurrencyRate({
    required this.code,
    required this.date,
    required this.buy,
    required this.sell,
    required this.multiplier,
  });

  final String code;
  final String date;

  /// Покупка банком (value0): я продаю валюту банку.
  final double buy;

  /// Продажа банком (value1): я покупаю валюту у банка.
  final double sell;

  final int multiplier;

  /// BYN за 1 единицу валюты (покупка).
  double get buyPerUnit => buy / multiplier;

  /// BYN за 1 единицу валюты (продажа).
  double get sellPerUnit => sell / multiplier;
}

class CurrencyRatesSnapshot {
  CurrencyRatesSnapshot({
    required this.date,
    required this.ratesByCode,
    this.warnings = const [],
  });

  final String date;
  final Map<String, BankCurrencyRate> ratesByCode;

  /// Частичные сбои по валютам. Пользовательский экран их не показывает.
  final List<String> warnings;
}

/// Сбой загрузки. [message] можно показать в интерфейсе, [diagnostics] — в лог.
class CurrencyRatesException implements Exception {
  const CurrencyRatesException({
    required this.message,
    required this.diagnostics,
  });

  final String message;
  final List<String> diagnostics;

  @override
  String toString() {
    if (diagnostics.isEmpty) return 'CurrencyRatesException: $message';
    return 'CurrencyRatesException: $message [${diagnostics.join('; ')}]';
  }
}

class CurrencyRatesService {
  /// Текст розовой плашки на главной. Детали сбоя в него не входят.
  static const userFacingLoadError =
      'Не удалось загрузить курсы банков. Попробуй обновить.';

  static final Uri directBase = Uri.parse(
    'https://myfin.by/ajaxnew/currency-best-chart',
  );

  static const webPath = '/api/currency-best-chart';

  /// [client], [isWeb] и [endpoint] нужны тестам. В приложении достаточно
  /// конструктора по умолчанию: веб ходит на same-origin прокси, остальные
  /// платформы — напрямую в myfin.
  CurrencyRatesService({http.Client? client, bool? isWeb, Uri? endpoint})
    : _client = client ?? http.Client(),
      _isWeb = isWeb ?? kIsWeb,
      _endpoint = endpoint;

  final http.Client _client;
  final bool _isWeb;
  final Uri? _endpoint;

  Future<CurrencyRatesSnapshot> fetchBankSnapshot({
    Iterable<String>? codes,
    int cityId = kDefaultMyfinCityId,
  }) async {
    final wanted = (codes ?? kPrimaryCurrencyCodes)
        .map((c) => c.toUpperCase())
        .where((c) => c != 'BYN')
        .where(kMyfinCurrencyMeta.containsKey)
        .toList();

    if (wanted.isEmpty) {
      throw const CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: ['no currencies to load'],
      );
    }

    if (_isWeb) {
      return _fetchViaProxy(wanted, cityId);
    }
    return _fetchDirect(wanted, cityId);
  }

  Future<CurrencyRatesSnapshot> _fetchViaProxy(
    List<String> wanted,
    int cityId,
  ) async {
    final codeById = <int, String>{};
    final ids = <int>[];
    for (final code in wanted) {
      final meta = kMyfinCurrencyMeta[code];
      if (meta == null) continue;
      codeById[meta.id] = code;
      ids.add(meta.id);
    }
    ids.sort();

    final endpoint = _endpoint ?? _sameOriginEndpoint();
    final uri = endpoint.replace(
      queryParameters: {
        'currency_id': ids.join(','),
        'days': '7',
        'city_id': '$cityId',
      },
    );

    final http.Response response;
    try {
      response = await _client.get(uri).timeout(const Duration(seconds: 20));
    } catch (error, stackTrace) {
      final detail = 'GET $uri failed: $error';
      _log(detail, error, stackTrace);
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: [detail],
      );
    }

    if (response.statusCode != 200) {
      final diagnostics = <String>[
        'GET $uri -> HTTP ${response.statusCode}',
        ..._proxyErrorDetails(response.body),
      ];
      _log(diagnostics.join('; '));
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: diagnostics,
      );
    }

    final Object? decoded;
    try {
      decoded = jsonDecode(response.body);
    } catch (error, stackTrace) {
      final diagnostics = <String>['GET $uri returned invalid JSON: $error'];
      _log(diagnostics.single, error, stackTrace);
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: diagnostics,
      );
    }

    if (decoded is! Map) {
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: ['GET $uri returned a JSON ${decoded.runtimeType}'],
      );
    }

    final charts = decoded['charts'];
    final warnings = _warningsFromProxyErrors(decoded['errors']);
    if (charts is! Map) {
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: ['GET $uri JSON has no charts object', ...warnings],
      );
    }

    final rates = _bynRates();
    String? latestDate;
    for (final id in ids) {
      final code = codeById[id]!;
      final chart = charts['$id'];
      if (chart == null) {
        if (!warnings.any((warning) => warning.startsWith('$code:'))) {
          warnings.add('$code: missing from proxy response');
        }
        continue;
      }
      final parsed = _readChart(code, chart);
      if (parsed.problem != null) {
        warnings.add(parsed.problem!);
        continue;
      }
      final rate = parsed.rate!;
      rates[rate.code] = rate;
      if (latestDate == null || rate.date.compareTo(latestDate) > 0) {
        latestDate = rate.date;
      }
    }

    return _finish(
      uri: uri,
      rates: rates,
      latestDate: latestDate,
      warnings: warnings,
    );
  }

  Future<CurrencyRatesSnapshot> _fetchDirect(
    List<String> wanted,
    int cityId,
  ) async {
    final results = await Future.wait(
      wanted.map((code) => _fetchOneDirect(code, cityId)),
      eagerError: false,
    );

    final rates = _bynRates();
    final warnings = <String>[];
    String? latestDate;
    for (final result in results) {
      final problem = result.problem;
      if (problem != null) warnings.add(problem);
      final rate = result.rate;
      if (rate == null) continue;
      rates[rate.code] = rate;
      if (latestDate == null || rate.date.compareTo(latestDate) > 0) {
        latestDate = rate.date;
      }
    }

    return _finish(
      uri: _endpoint ?? directBase,
      rates: rates,
      latestDate: latestDate,
      warnings: warnings,
    );
  }

  Future<({BankCurrencyRate? rate, String? problem})> _fetchOneDirect(
    String code,
    int cityId,
  ) async {
    final meta = kMyfinCurrencyMeta[code];
    if (meta == null) return (rate: null, problem: null);

    final endpoint = _endpoint ?? directBase;
    final uri = endpoint.replace(
      queryParameters: {
        'currency_id': '${meta.id}',
        'days': '7',
        'city_id': '$cityId',
      },
    );

    // Без кастомных заголовков: иначе браузер шлёт CORS preflight,
    // а myfin не отдаёт Access-Control-Allow-Headers.
    try {
      final response = await _client
          .get(uri)
          .timeout(const Duration(seconds: 12));
      if (response.statusCode != 200) {
        final body = _snippet(response.body);
        final detail = body.isEmpty
            ? '$code: HTTP ${response.statusCode}'
            : '$code: HTTP ${response.statusCode}: $body';
        _log('GET $uri -> $detail');
        return (rate: null, problem: detail);
      }

      final Object? decoded;
      try {
        decoded = jsonDecode(response.body);
      } catch (error) {
        final detail = '$code: invalid JSON ($error)';
        _log('GET $uri -> $detail');
        return (rate: null, problem: detail);
      }
      final parsed = _readChart(code, decoded);
      if (parsed.problem != null) {
        _log('GET $uri -> ${parsed.problem}');
      }
      return parsed;
    } catch (error, stackTrace) {
      final detail = '$code: $error';
      _log('GET $uri failed: $detail', error, stackTrace);
      return (rate: null, problem: detail);
    }
  }

  CurrencyRatesSnapshot _finish({
    required Uri uri,
    required Map<String, BankCurrencyRate> rates,
    required String? latestDate,
    required List<String> warnings,
  }) {
    if (warnings.isNotEmpty) {
      _log('Partial bank rates from $uri: ${warnings.join('; ')}');
    }
    if (rates.length <= 1) {
      final diagnostics = warnings.isEmpty
          ? <String>['no bank rates were loaded from $uri']
          : warnings;
      _log('Bank rates failed from $uri: ${diagnostics.join('; ')}');
      throw CurrencyRatesException(
        message: userFacingLoadError,
        diagnostics: diagnostics,
      );
    }

    return CurrencyRatesSnapshot(
      date: latestDate ?? '',
      ratesByCode: rates,
      warnings: List<String>.unmodifiable(warnings),
    );
  }

  Map<String, BankCurrencyRate> _bynRates() {
    return {
      'BYN': const BankCurrencyRate(
        code: 'BYN',
        date: '',
        buy: 1,
        sell: 1,
        multiplier: 1,
      ),
    };
  }

  ({BankCurrencyRate? rate, String? problem}) _readChart(
    String code,
    Object? decoded,
  ) {
    final meta = kMyfinCurrencyMeta[code];
    if (meta == null) {
      return (rate: null, problem: '$code: unknown currency');
    }
    if (decoded is! List || decoded.isEmpty) {
      return (rate: null, problem: '$code: expected a non-empty JSON array');
    }
    final last = decoded.last;
    if (last is! Map) {
      return (rate: null, problem: '$code: chart point is not an object');
    }
    final date = last['date']?.toString();
    final buy = _asDouble(last['value0']);
    final sell = _asDouble(last['value1']);
    if (date == null ||
        date.isEmpty ||
        buy == null ||
        sell == null ||
        buy <= 0 ||
        sell <= 0) {
      return (
        rate: null,
        problem: '$code: missing date/value0/value1 in the last point',
      );
    }
    return (
      rate: BankCurrencyRate(
        code: code,
        date: date,
        buy: buy,
        sell: sell,
        multiplier: meta.multiplier,
      ),
      problem: null,
    );
  }

  List<String> _warningsFromProxyErrors(Object? errors) {
    if (errors is! Map) return <String>[];
    final warnings = <String>[];
    for (final entry in errors.entries) {
      warnings.add('${_labelForId(entry.key)}: ${entry.value}');
    }
    return warnings;
  }

  List<String> _proxyErrorDetails(String body) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map) {
        final fromErrors = _warningsFromProxyErrors(decoded['errors']);
        if (fromErrors.isNotEmpty) return fromErrors;
        final error = decoded['error'];
        if (error != null) return ['$error'];
      }
    } catch (_) {
      // Тело не JSON — покажем короткий фрагмент ниже.
    }
    final bodySnippet = _snippet(body);
    if (bodySnippet.isEmpty) return const [];
    return [bodySnippet];
  }

  String _labelForId(Object? id) {
    final parsed = int.tryParse(id.toString());
    for (final entry in kMyfinCurrencyMeta.entries) {
      if (entry.value.id == parsed) return entry.key;
    }
    return id.toString();
  }

  Uri _sameOriginEndpoint() {
    final base = Uri.base;
    if (base.host.isEmpty) return Uri.parse(webPath);
    return Uri(
      scheme: base.scheme.isEmpty ? 'https' : base.scheme,
      host: base.host,
      port: base.hasPort ? base.port : null,
      path: webPath,
    );
  }

  static double? _asDouble(Object? value) {
    if (value is num) return value.toDouble();
    if (value is String) return double.tryParse(value.replaceAll(',', '.'));
    return null;
  }

  static String _snippet(String body) {
    final compact = body.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (compact.length <= 180) return compact;
    return '${compact.substring(0, 180)}…';
  }

  void _log(String message, [Object? error, StackTrace? stackTrace]) {
    developer.log(
      message,
      name: 'CurrencyRatesService',
      error: error,
      stackTrace: stackTrace,
      level: 1000,
    );
  }
}
