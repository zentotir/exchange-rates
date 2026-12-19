import 'package:exchange_rates/main.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('splash is shown before the rates screen', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: AppSplashPage()));

    expect(find.byType(AppSplashPage), findsOneWidget);
    expect(find.byIcon(Icons.favorite_rounded), findsOneWidget);

    // Let the one-shot letter and heart animations finish so no timer is left.
    await tester.pump(const Duration(seconds: 8));
  });
}
