/**
 * Same-origin proxy for myfin.by best bank rates.
 *
 * iOS browsers never receive usable JSON from myfin: the site sits behind
 * Tengine + SafeLine (`sl-session`), direct navigation on iPhone renders a
 * blank page, and OPTIONS responses omit Access-Control-Allow-Headers.
 * Parallel bursts from non-RU addresses also fail intermittently with
 * "Broken pipe".
 *
 * This function fetches the chart server-side, retries transient failures,
 * and caches a successful batch for 10 minutes on Netlify's CDN (durable +
 * stale-while-revalidate) so phones hit the edge instead of the WAF.
 *
 * Browser-like headers below were checked against the live endpoint: a GET
 * returns `application/json` with HTTP 200. The upstream path is fixed;
 * callers can only pass numeric currency, day and city ids.
 */

const UPSTREAM = "https://myfin.by/ajaxnew/currency-best-chart";

/** Fresh window for the in-memory copy. Matches the CDN s-maxage. */
export const MEMORY_FRESH_MS = 10 * 60 * 1000;

/** How long a warm instance may serve the last good chart when myfin errors. */
export const MEMORY_STALE_MS = 60 * 60 * 1000;

const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 2500;
const BATCH_DEADLINE_MS = 8000;
const MAX_IDS = 12;
const UPSTREAM_CONCURRENCY = 3;

const BROWSER_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "ru-BY,ru;q=0.9,en-US;q=0.8,en;q=0.7",
  Referer: "https://myfin.by/currency/minsk",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const memoryCache = new Map();
const inflightCache = new Map();

export function clearMemoryCache() {
  memoryCache.clear();
  inflightCache.clear();
}

export function cacheKey(currencyId, days, cityId) {
  return `${currencyId}:${days}:${cityId}`;
}

function defaultLog(level, fields) {
  const line = JSON.stringify({
    source: "currency-best-chart",
    level,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.warn(line);
}

function jsonResponse(status, payload, cacheMode) {
  const headers = {
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  };

  if (cacheMode === "fresh") {
    // Browser: 5 minutes. Netlify CDN: 10 minutes fresh, then up to a day
    // stale-while-revalidate. `durable` shares that object across edges.
    headers["Cache-Control"] = "public, max-age=300";
    headers["Netlify-CDN-Cache-Control"] =
      "public, durable, s-maxage=600, stale-while-revalidate=86400";
  } else if (cacheMode === "partial") {
    headers["Cache-Control"] = "public, max-age=30";
    headers["Netlify-CDN-Cache-Control"] =
      "public, max-age=30, stale-while-revalidate=30";
  } else if (cacheMode === "stale") {
    headers["Cache-Control"] = "public, max-age=60";
    headers["Netlify-CDN-Cache-Control"] =
      "public, max-age=60, stale-while-revalidate=60";
  } else {
    headers["Cache-Control"] = "no-store";
    headers["Netlify-CDN-Cache-Control"] = "no-store";
  }

  return new Response(JSON.stringify(payload), { status, headers });
}

function readUrl(request) {
  try {
    return new URL(request.url);
  } catch {
    return new URL(request.url, "https://mobile-exchange-rates.netlify.app");
  }
}

function parseCurrencyIds(raw) {
  if (raw == null || String(raw).trim() === "") {
    return { error: "currency_id is required" };
  }
  const parts = String(raw)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > MAX_IDS) {
    return { error: `currency_id must list 1-${MAX_IDS} numeric ids` };
  }
  const ids = [];
  const seen = new Set();
  for (const part of parts) {
    if (!/^[1-9]\d{0,4}$/.test(part)) {
      return { error: `invalid currency_id "${part}"` };
    }
    const id = Number(part);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids };
}

function parseBounded(raw, { name, fallback, min, max }) {
  if (raw == null || String(raw).trim() === "") return { value: fallback };
  const text = String(raw).trim();
  if (!/^[1-9]\d{0,4}$/.test(text)) return { error: `invalid ${name}` };
  const value = Number(text);
  if (value < min || value > max) return { error: `invalid ${name}` };
  return { value };
}

function snippet(text) {
  return String(text).replace(/\s+/g, " ").trim().slice(0, 180);
}

function publicErrorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(/\s+/g, " ").trim().slice(0, 160);
  return message || "upstream request failed";
}

function isTransientStatus(status) {
  return (
    status === 403 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function isTransientError(error) {
  if (!error) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  const cause = error.cause;
  const blob = `${error.message || ""} ${cause?.message || ""} ${cause?.code || ""}`.toLowerCase();
  return (
    blob.includes("broken pipe") ||
    blob.includes("econnreset") ||
    blob.includes("etimedout") ||
    blob.includes("eai_again") ||
    blob.includes("epipe") ||
    blob.includes("socket") ||
    blob.includes("network") ||
    blob.includes("fetch failed") ||
    blob.includes("terminated") ||
    blob.includes("timed out") ||
    blob.includes("timeout") ||
    error.name === "TypeError"
  );
}

function isChart(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  const last = value[value.length - 1];
  if (last == null || typeof last !== "object") return false;
  return last.date != null && last.value0 != null && last.value1 != null;
}

function classifyBody(status, text) {
  const trimmed = text.trim().slice(0, 100_000);
  if (status >= 200 && status < 300 && trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isChart(parsed)) return { ok: true, chart: parsed };
      const error = new Error("upstream returned an empty or invalid chart");
      error.snippet = snippet(trimmed);
      return { ok: false, retry: false, error };
    } catch (error) {
      const wrapped = new Error("upstream returned invalid JSON");
      wrapped.cause = error;
      wrapped.snippet = snippet(trimmed);
      return { ok: false, retry: true, error: wrapped };
    }
  }

  if (status >= 200 && status < 300) {
    const error = new Error("upstream returned a non-chart body");
    error.status = status;
    error.snippet = snippet(trimmed);
    return { ok: false, retry: true, error };
  }

  const error = new Error(`upstream status ${status}`);
  error.status = status;
  error.snippet = snippet(trimmed);
  return { ok: false, retry: isTransientStatus(status), error };
}

function upstreamUrl(currencyId, days, cityId) {
  const url = new URL(UPSTREAM);
  url.searchParams.set("currency_id", String(currencyId));
  url.searchParams.set("days", String(days));
  url.searchParams.set("city_id", String(cityId));
  return url;
}

async function fetchWithRetries(currencyId, days, cityId, deps) {
  const url = upstreamUrl(currencyId, days, cityId);
  let lastError = new Error("upstream request failed");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const remaining = deps.deadlineAt - deps.now();
    if (remaining <= 0) {
      lastError = new Error("upstream deadline exceeded");
      break;
    }

    try {
      const timeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, remaining);
      const response = await deps.fetchImpl(url, {
        headers: BROWSER_HEADERS,
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      const classified = classifyBody(response.status, text);
      if (classified.ok) return classified.chart;
      lastError = classified.error;
      if (!classified.retry || attempt === MAX_ATTEMPTS) break;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (!isTransientError(lastError) || attempt === MAX_ATTEMPTS) break;
    }

    deps.log("warn", {
      msg: "myfin chart retry",
      currencyId,
      attempt,
      error: publicErrorMessage(lastError),
    });
    const backoff = Math.min(1000, 200 * attempt);
    if (deps.deadlineAt - deps.now() <= backoff) break;
    await deps.sleep(backoff);
  }

  if (lastError.snippet) {
    deps.log("error", {
      msg: "myfin chart failed",
      currencyId,
      days,
      cityId,
      error: publicErrorMessage(lastError),
      snippet: lastError.snippet,
    });
  }
  throw lastError;
}

async function fetchAndStore(currencyId, days, cityId, deps) {
  const chart = await fetchWithRetries(currencyId, days, cityId, deps);
  deps.memory.set(cacheKey(currencyId, days, cityId), {
    storedAt: deps.now(),
    chart,
  });
  return chart;
}

async function loadChart(currencyId, days, cityId, deps) {
  const key = cacheKey(currencyId, days, cityId);
  const cached = deps.memory.get(key);
  if (cached && deps.now() - cached.storedAt <= MEMORY_FRESH_MS) {
    return { chart: cached.chart, source: "memory" };
  }

  let pending = deps.inflight.get(key);
  if (!pending) {
    pending = fetchAndStore(currencyId, days, cityId, deps).finally(() => {
      if (deps.inflight.get(key) === pending) deps.inflight.delete(key);
    });
    deps.inflight.set(key, pending);
  }

  try {
    const chart = await pending;
    return { chart, source: "upstream" };
  } catch (error) {
    if (cached && deps.now() - cached.storedAt <= MEMORY_STALE_MS) {
      return { chart: cached.chart, source: "stale" };
    }
    throw error;
  }
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index]);
    }
  }
  const workers = Math.min(Math.max(limit, 0), items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function depsFrom(options, now) {
  return {
    fetchImpl: options.fetchImpl ?? fetch,
    now,
    sleep:
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    memory: options.memory ?? memoryCache,
    inflight: options.inflight ?? inflightCache,
    log: options.log ?? defaultLog,
    deadlineAt: now() + BATCH_DEADLINE_MS,
  };
}

async function handle(request, options) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Headers": "Accept, Content-Type",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Max-Age": "86400",
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method !== "GET") {
    return jsonResponse(405, { error: "method not allowed" }, "none");
  }

  const url = readUrl(request);
  const ids = parseCurrencyIds(url.searchParams.get("currency_id"));
  if (ids.error) return jsonResponse(400, { error: ids.error }, "none");

  const days = parseBounded(url.searchParams.get("days"), {
    name: "days",
    fallback: 7,
    min: 1,
    max: 30,
  });
  if (days.error) return jsonResponse(400, { error: days.error }, "none");

  const city = parseBounded(url.searchParams.get("city_id"), {
    name: "city_id",
    fallback: 1,
    min: 1,
    max: 10000,
  });
  if (city.error) return jsonResponse(400, { error: city.error }, "none");

  const now = options.now ?? Date.now;
  const deps = depsFrom(options, now);

  const rows = await mapPool(ids.ids, UPSTREAM_CONCURRENCY, async (currencyId) => {
    try {
      const loaded = await loadChart(currencyId, days.value, city.value, deps);
      return { currencyId, chart: loaded.chart, source: loaded.source };
    } catch (error) {
      deps.log("error", {
        msg: "myfin chart failed",
        currencyId,
        days: days.value,
        cityId: city.value,
        error: publicErrorMessage(error),
      });
      return { currencyId, error: publicErrorMessage(error) };
    }
  });

  const charts = {};
  const errors = {};
  const sources = [];
  for (const row of rows) {
    const key = String(row.currencyId);
    if (row.chart) {
      charts[key] = row.chart;
      sources.push(row.source);
    } else {
      errors[key] = row.error || "upstream request failed";
    }
  }

  if (Object.keys(charts).length === 0) {
    return jsonResponse(
      502,
      { error: "upstream_unavailable", charts, errors },
      "none",
    );
  }

  let cacheMode = "fresh";
  if (Object.keys(errors).length > 0) cacheMode = "partial";
  else if (sources.some((source) => source === "stale")) cacheMode = "stale";

  const response = jsonResponse(200, { charts, errors }, cacheMode);
  if (sources.length > 0 && sources.every((source) => source === "memory")) {
    response.headers.set("X-Rates-Cache", "hit");
  } else if (sources.some((source) => source === "stale")) {
    response.headers.set("X-Rates-Cache", "stale");
  } else if (Object.keys(errors).length > 0) {
    response.headers.set("X-Rates-Cache", "partial");
  } else {
    response.headers.set("X-Rates-Cache", "miss");
  }
  return response;
}

export async function handleCurrencyChart(request, options = {}) {
  try {
    return await handle(request, options);
  } catch (error) {
    defaultLog("error", {
      msg: "currency proxy failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(500, { error: "proxy_failure" }, "none");
  }
}

// Routed by netlify.toml to /.netlify/functions/currency-best-chart.
// A config.path would hide that default URL and make the redirect miss.
export default async function currencyBestChart(request) {
  return handleCurrencyChart(request);
}
