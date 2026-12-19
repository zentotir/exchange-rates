.PHONY: get clean run run-chrome run-android apk appbundle web web-serve test functions-test

get:
	flutter pub get

clean:
	flutter clean
	flutter pub get

run:
	flutter run

run-chrome:
	flutter run -d chrome

run-android:
	flutter run -d android

apk:
	flutter build apk --release

appbundle:
	flutter build appbundle --release

web:
	flutter build web --release

web-serve: web
	python3 -m http.server 5500 --directory build/web

test:
	flutter test

functions-test:
	node --test netlify/functions/currency-best-chart.test.mjs
