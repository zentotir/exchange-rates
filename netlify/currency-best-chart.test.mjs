import assert from "node:assert/strict";
import test from "node:test";

import {
  MEMORY_FRESH_MS,
  clearMemoryCache,
  handleCurrencyChart,
} from "./functions/currency-best-chart.mjs";

const CHART = [
  { date: "2026-12-18", value0: "3.01", value1: "3.02" },
  { date: "2026-12-19", value0: "3.03", value1: "3.05" },
];

function isolated(overrides = {}) {
  return {
    memory: new Map(),
    inflight: new Map(),
    sleep: async () => {},
    log() {},
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function request(query) {
  return new Request(
    `https://mobile-exchange-rates.netlify.app/api/currency-best-chart?${query}`,
  );
}

test("rejects a non-numeric currency id without calling upstream", async () => {
  let calls = 0;
  const response = await handleCurrencyChart(
    request("currency_id=1%26drop=1"),
    isolated({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(CHART);
      },
    }),
  );
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
  const body = await response.json();
  assert.match(body.error, /invalid currency_id/);
});

test("rejects more than 12 currency ids", async () => {
  const ids = Array.from({ length: 13 }, (_, index) => index + 1).join(",");
  const response = await handleCurrencyChart(
    request(`currency_id=${ids}`),
    isolated({ fetchImpl: async () => jsonResponse(CHART) }),
  );
  assert.equal(response.status, 400);
});

test("proxies one chart with browser headers and CDN cache headers", async () => {
  const seen = [];
  const response = await handleCurrencyChart(
    request("currency_id=1&days=7&city_id=1"),
    isolated({
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), headers: init.headers });
        return jsonResponse(CHART);
      },
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Rates-Cache"), "miss");
  assert.match(response.headers.get("Cache-Control"), /max-age=300/);
  assert.match(
    response.headers.get("Netlify-CDN-Cache-Control"),
    /durable/,
  );
  assert.match(
    response.headers.get("Netlify-CDN-Cache-Control"),
    /s-maxage=600/,
  );
  assert.match(
    response.headers.get("Netlify-CDN-Cache-Control"),
    /stale-while-revalidate=86400/,
  );

  const body = await response.json();
  assert.equal(body.charts["1"][1].value0, "3.03");
  assert.deepEqual(body.errors, {});

  assert.equal(seen.length, 1);
  const upstream = new URL(seen[0].url);
  assert.equal(upstream.origin, "https://myfin.by");
  assert.equal(upstream.pathname, "/ajaxnew/currency-best-chart");
  assert.equal(upstream.searchParams.get("currency_id"), "1");
  assert.equal(upstream.searchParams.get("days"), "7");
  assert.equal(upstream.searchParams.get("city_id"), "1");
  assert.match(seen[0].headers["User-Agent"], /Chrome/);
  assert.equal(seen[0].headers.Referer, "https://myfin.by/currency/minsk");
  assert.equal(seen[0].headers.Cookie, undefined);
});

test("retries broken pipe and then caches the chart in memory", async () => {
  let calls = 0;
  const options = isolated({
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error("Broken pipe");
      return jsonResponse(CHART);
    },
  });

  const first = await handleCurrencyChart(
    request("currency_id=1&days=7&city_id=1"),
    options,
  );
  assert.equal(first.status, 200);
  assert.equal(calls, 3);
  assert.equal(first.headers.get("X-Rates-Cache"), "miss");

  const second = await handleCurrencyChart(
    request("currency_id=1&days=7&city_id=1"),
    options,
  );
  assert.equal(second.status, 200);
  assert.equal(calls, 3);
  assert.equal(second.headers.get("X-Rates-Cache"), "hit");
  const body = await second.json();
  assert.equal(body.charts["1"][1].value1, "3.05");
});

test("retries a WAF HTML body", async () => {
  let calls = 0;
  const response = await handleCurrencyChart(
    request("currency_id=4"),
    isolated({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("<html>safeline</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return jsonResponse(CHART);
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  const body = await response.json();
  assert.ok(Array.isArray(body.charts["4"]));
});

test("does not retry a definitive empty chart", async () => {
  let calls = 0;
  const response = await handleCurrencyChart(
    request("currency_id=8"),
    isolated({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse([]);
      },
    }),
  );
  assert.equal(response.status, 502);
  assert.equal(calls, 1);
  const body = await response.json();
  assert.match(body.errors["8"], /empty or invalid chart/);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("returns a partial batch and only short-caches it", async () => {
  const response = await handleCurrencyChart(
    request("currency_id=1,4"),
    isolated({
      fetchImpl: async (url) => {
        const id = new URL(String(url)).searchParams.get("currency_id");
        if (id === "4") {
          return new Response("nope", { status: 503 });
        }
        return jsonResponse(CHART);
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Rates-Cache"), "partial");
  assert.match(response.headers.get("Cache-Control"), /max-age=30/);
  const body = await response.json();
  assert.ok(body.charts["1"]);
  assert.equal(body.charts["4"], undefined);
  assert.match(body.errors["4"], /upstream status 503/);
});

test("serves a stale memory chart when upstream keeps failing", async () => {
  let clock = 1_000_000;
  const options = isolated({
    now: () => clock,
    fetchImpl: async () => jsonResponse(CHART),
  });
  const primed = await handleCurrencyChart(request("currency_id=1"), options);
  assert.equal(primed.status, 200);

  clock += MEMORY_FRESH_MS + 5_000;
  let calls = 0;
  options.fetchImpl = async () => {
    calls += 1;
    throw new Error("Broken pipe");
  };

  const response = await handleCurrencyChart(request("currency_id=1"), options);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Rates-Cache"), "stale");
  assert.ok(calls >= 1);
  const body = await response.json();
  assert.equal(body.charts["1"][1].value0, "3.03");
  assert.deepEqual(body.errors, {});
});

test("collapses concurrent fetches for the same chart", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const options = isolated({
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse(CHART);
    },
  });
  const first = handleCurrencyChart(request("currency_id=1,1"), options);
  const second = handleCurrencyChart(request("currency_id=1"), options);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  release();
  const responses = await Promise.all([first, second]);
  assert.equal(responses[0].status, 200);
  assert.equal(responses[1].status, 200);
  assert.equal(calls, 1);
});

test("live myfin.by returns a USD and EUR chart and the second read is cached", { timeout: 30_000 }, async () => {
  clearMemoryCache();
  const first = await handleCurrencyChart(
    request("currency_id=1,4&days=7&city_id=1"),
  );
  assert.equal(first.status, 200, await first.clone().text());
  const body = await first.json();
  for (const id of ["1", "4"]) {
    const chart = body.charts[id];
    assert.ok(Array.isArray(chart) && chart.length > 0, id);
    const last = chart[chart.length - 1];
    assert.match(last.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number(String(last.value0).replace(",", ".")) > 0);
    assert.ok(Number(String(last.value1).replace(",", ".")) > 0);
  }
  assert.deepEqual(body.errors, {});
  assert.match(first.headers.get("Netlify-CDN-Cache-Control"), /s-maxage=600/);

  const second = await handleCurrencyChart(
    request("currency_id=1,4&days=7&city_id=1"),
  );
  assert.equal(second.headers.get("X-Rates-Cache"), "hit");
  const cached = await second.json();
  assert.equal(
    cached.charts["1"][cached.charts["1"].length - 1].date,
    body.charts["1"][body.charts["1"].length - 1].date,
  );
});
