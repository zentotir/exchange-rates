import 'dart:convert';

import 'package:exchange_rates/features/converter/data/currency_rates_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  const chart = [
    {'date': '2026-12-18', 'value0': '3.00', 'value1': '3.10'},
    {'date': '2026-12-19', 'value0': '3.03', 'value1': '3.05'},
  ];

  test('web client loads a batch from the same-origin proxy', () async {
    final seen = <Uri>[];
    final client = MockClient((request) async {
      seen.add(request.url);
      expect(request.headers.keys, isNot(contains('x-requested-with')));
      return http.Response(
        jsonEncode({
          'charts': {'1': chart, '4': chart, '5': chart},
          'errors': const <String, String>{},
        }),
        200,
        headers: {'content-type': 'application/json'},
      );
    });

    final service = CurrencyRatesService(
      client: client,
      isWeb: true,
      endpoint: Uri.parse('https://app.test/api/currency-best-chart'),
    );

    final snapshot = await service.fetchBankSnapshot(
      codes: const ['RUB', 'BYN', 'USD', 'EUR'],
    );

    expect(seen, hasLength(1));
    expect(seen.single.host, 'app.test');
    expect(seen.single.path, '/api/currency-best-chart');
    expect(seen.single.queryParameters['currency_id'], '1,4,5');
    expect(seen.single.queryParameters['days'], '7');
    expect(seen.single.queryParameters['city_id'], '1');
    expect(seen.single.toString(), isNot(contains('myfin.by')));

    expect(snapshot.date, '2026-12-19');
    expect(snapshot.warnings, isEmpty);
    expect(snapshot.ratesByCode['USD']!.buy, 3.03);
    expect(snapshot.ratesByCode['USD']!.sell, 3.05);
    expect(snapshot.ratesByCode['USD']!.buyPerUnit, 3.03);
    expect(snapshot.ratesByCode['RUB']!.multiplier, 100);
    expect(snapshot.ratesByCode['RUB']!.buyPerUnit, closeTo(0.0303, 1e-9));
    expect(snapshot.ratesByCode['BYN']!.buy, 1);
    expect(
      snapshot.ratesByCode.keys,
      containsAll(['BYN', 'USD', 'EUR', 'RUB']),
    );
  });

  test(
    'web client keeps the Russian message and exposes proxy diagnostics',
    () async {
      var calls = 0;
      final client = MockClient((request) async {
        calls += 1;
        expect(request.url.host, 'app.test');
        expect(
          request.headers.keys.map((key) => key.toLowerCase()),
          isNot(contains('user-agent')),
        );
        return http.Response(
          jsonEncode({
            'error': 'upstream_unavailable',
            'charts': const <String, dynamic>{},
            'errors': {'1': 'Broken pipe'},
          }),
          502,
        );
      });
      final service = CurrencyRatesService(
        client: client,
        isWeb: true,
        endpoint: Uri.parse('https://app.test/api/currency-best-chart'),
      );

      await expectLater(
        service.fetchBankSnapshot(codes: const ['USD']),
        throwsA(
          isA<CurrencyRatesException>()
              .having(
                (error) => error.message,
                'message',
                CurrencyRatesService.userFacingLoadError,
              )
              .having(
                (error) => error.toString(),
                'diagnostics',
                allOf(
                  contains('HTTP 502'),
                  contains('USD: Broken pipe'),
                  isNot(contains('myfin.by')),
                ),
              ),
        ),
      );
      expect(calls, 1);
    },
  );

  test(
    'web client reports a thrown network error instead of swallowing it',
    () async {
      final client = MockClient((request) async {
        throw Exception('Broken pipe');
      });
      final service = CurrencyRatesService(
        client: client,
        isWeb: true,
        endpoint: Uri.parse('https://app.test/api/currency-best-chart'),
      );

      await expectLater(
        service.fetchBankSnapshot(codes: const ['USD']),
        throwsA(
          isA<CurrencyRatesException>().having(
            (error) => error.diagnostics.join('\n'),
            'diagnostics',
            contains('Broken pipe'),
          ),
        ),
      );
    },
  );

  test('web client keeps successful currencies and records the rest', () async {
    final client = MockClient((request) async {
      return http.Response(
        jsonEncode({
          'charts': {'1': chart},
          'errors': {'4': 'upstream status 503'},
        }),
        200,
      );
    });
    final service = CurrencyRatesService(
      client: client,
      isWeb: true,
      endpoint: Uri.parse('https://app.test/api/currency-best-chart'),
    );

    final snapshot = await service.fetchBankSnapshot(
      codes: const ['USD', 'EUR'],
    );

    expect(snapshot.ratesByCode.containsKey('USD'), isTrue);
    expect(snapshot.ratesByCode.containsKey('EUR'), isFalse);
    expect(snapshot.warnings, ['EUR: upstream status 503']);
  });

  test('native client loads one batch from the production proxy', () async {
    final seen = <Uri>[];
    final client = MockClient((request) async {
      seen.add(request.url);
      expect(
        request.headers.keys.map((key) => key.toLowerCase()),
        isNot(contains('user-agent')),
      );
      return http.Response(
        jsonEncode({
          'charts': {'1': chart, '4': chart, '5': chart},
          'errors': const <String, String>{},
        }),
        200,
      );
    });
    final service = CurrencyRatesService(client: client, isWeb: false);

    final snapshot = await service.fetchBankSnapshot(
      codes: const ['USD', 'EUR', 'RUB', 'BYN'],
    );

    expect(seen, hasLength(1));
    expect(seen.single.host, CurrencyRatesService.nativeProxy.host);
    expect(seen.single.path, CurrencyRatesService.webPath);
    expect(seen.single.queryParameters['currency_id'], '1,4,5');
    expect(seen.single.toString(), isNot(contains('myfin.by')));
    expect(snapshot.ratesByCode['USD']!.sell, 3.05);
    expect(snapshot.ratesByCode['RUB']!.buyPerUnit, closeTo(0.0303, 1e-9));
    expect(snapshot.warnings, isEmpty);
  });

  test('native client falls back to myfin when the proxy fails', () async {
    final seen = <http.Request>[];
    final client = MockClient((request) async {
      seen.add(request);
      if (request.url.host != 'myfin.by') {
        return http.Response(
          jsonEncode({
            'error': 'upstream_unavailable',
            'charts': const <String, dynamic>{},
            'errors': {'1': 'Broken pipe'},
          }),
          502,
        );
      }
      final id = request.url.queryParameters['currency_id'];
      if (id == '1') {
        return http.Response(jsonEncode(chart), 200);
      }
      if (id == '5') {
        return http.Response(
          '[{"date":"2026-12-19","value0":"32.0","value1":"33.0"}]',
          200,
        );
      }
      return http.Response('<html>blocked</html>', 503);
    });
    final service = CurrencyRatesService(client: client, isWeb: false);

    final snapshot = await service.fetchBankSnapshot(
      codes: const ['USD', 'EUR', 'RUB', 'BYN'],
    );

    final direct = seen
        .where((request) => request.url.host == 'myfin.by')
        .toList();
    expect(direct, isNotEmpty);
    expect(direct.map((request) => request.url.path).toSet(), {
      '/ajaxnew/currency-best-chart',
    });
    expect(
      direct
          .map((request) => request.url.queryParameters['currency_id'])
          .toSet(),
      {'1', '4', '5'},
    );
    expect(
      direct.every(
        (request) => request.headers['user-agent']!.contains('Chrome'),
      ),
      isTrue,
    );
    expect(
      direct.every((request) => request.headers['referer'] != null),
      isTrue,
    );
    expect(snapshot.ratesByCode['USD']!.sell, 3.05);
    expect(snapshot.ratesByCode['RUB']!.buy, 32);
    expect(snapshot.ratesByCode['RUB']!.buyPerUnit, 0.32);
    expect(snapshot.ratesByCode.containsKey('EUR'), isFalse);
    expect(snapshot.warnings.single, contains('EUR: HTTP 503'));
    expect(snapshot.warnings.single, contains('blocked'));
  });

  test('native client throws diagnostics when every request fails', () async {
    final client = MockClient((request) async {
      return http.Response('not-json', 200);
    });
    final service = CurrencyRatesService(client: client, isWeb: false);

    await expectLater(
      service.fetchBankSnapshot(codes: const ['USD']),
      throwsA(
        isA<CurrencyRatesException>().having(
          (error) => error.toString(),
          'toString',
          allOf(
            contains(CurrencyRatesService.userFacingLoadError),
            contains('proxy:'),
            contains('direct:'),
            contains('USD: invalid JSON'),
            contains('myfin.by'),
          ),
        ),
      ),
    );
  });
}
