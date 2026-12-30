// OGP の取得とパースの単体テスト。外部サイトへは接続せず、globalThis.fetch を差し替えて検証する。
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fetchOgp, fetchOgps, parseOgp } from "../src/ogp.ts";

const realFetch = globalThis.fetch;
const calls: string[] = [];
let handler: (url: URL, init?: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  calls.length = 0;
  handler = () => new Response("not found", { status: 404 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.href);
    return handler(url, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function page(head: string, contentType = "text/html; charset=utf-8"): Response {
  return new Response(`<!doctype html><html><head>${head}</head><body>本文</body></html>`, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

test("属性値の中の > でもメタタグを読み取れる", () => {
  const html = `<html><head><meta property="og:title" content="A -> B の話" /><title>別のタイトル</title></head></html>`;
  assert.equal(parseOgp(html, "https://example.com/").title, "A -> B の話");
});

test("og:title がなければ <title> を使う", () => {
  const html = `<html><head><title>ページタイトル</title></head></html>`;
  assert.equal(parseOgp(html, "https://example.com/").title, "ページタイトル");
});

test("</head> より後のメタタグは見ない", () => {
  const html = `<html><head><title>先頭</title></head><body><meta property="og:title" content="本文"></body></html>`;
  assert.equal(parseOgp(html, "https://example.com/").title, "先頭");
});

test("og:image は https だけ採用し、相対 URL は解決する", () => {
  const https = `<meta property="og:image" content="/cover.png">`;
  assert.equal(parseOgp(https, "https://example.com/post").image, "https://example.com/cover.png");
  const http = `<meta property="og:image" content="http://example.com/cover.png">`;
  assert.equal(parseOgp(http, "https://example.com/post").image, undefined);
});

test("HTML エンティティを戻し、未知の実体参照はそのまま残す", () => {
  const html = `<meta property="og:title" content="&lt;b&gt; &amp; &constructor; &#x1f600;">`;
  assert.equal(parseOgp(html, "https://example.com/").title, "<b> & &constructor; 😀");
});

test("長いタイトルは絵文字の途中で切らない", () => {
  const html = `<meta property="og:title" content="${"😀".repeat(200)}">`;
  const title = parseOgp(html, "https://example.com/").title ?? "";
  assert.ok(title.endsWith("…"));
  assert.equal([...title].length, 120);
});

test("閉じないタグが大量にあっても走査は極端に遅くならない", () => {
  const pathological = "<meta ".repeat(20000) + "<title>".repeat(20000);
  const started = performance.now();
  parseOgp(pathological, "https://example.com/");
  assert.ok(performance.now() - started < 1000, "入力サイズに対してほぼ比例する");
});

test("タイトルが取れなければ null を返す", async () => {
  handler = () => page(`<meta name="description" content="説明だけ">`);
  assert.equal(await fetchOgp("https://example.com/a"), null);
});

test("内部アドレスへは取りに行かない", async () => {
  for (const url of [
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://169.254.169.254/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fd12:3456::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fe80::1]/",
    "http://localhost/x",
    "http://localhost./x",
  ]) {
    assert.equal(await fetchOgp(url), null, url);
  }
  assert.equal(calls.length, 0, "1 回も取得しない");
});

test("リダイレクト先が内部アドレスなら取得しない", async () => {
  handler = (url) =>
    url.hostname === "example.com"
      ? new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } })
      : page(`<meta property="og:title" content="秘密">`);
  assert.equal(await fetchOgp("https://example.com/start"), null);
  assert.deepEqual(calls, ["https://example.com/start"]);
});

test("応答が遅いリンクはタイムアウトで打ち切る", async () => {
  handler = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  const started = performance.now();
  assert.equal(await fetchOgp("https://example.com/slow", 50), null);
  assert.ok(performance.now() - started < 2000);
});

test("Shift_JIS のページも読める", async () => {
  // <meta property="og:title" content="日本語テスト"> を Shift_JIS で書いたもの
  const bytes = Buffer.from(
    "3c21646f63747970652068746d6c3e3c68746d6c3e3c686561643e3c6d6574612070726f70657274793d226f673a7469746c652220636f6e74656e743d2293fa967b8cea836583588367223e3c2f686561643e3c2f68746d6c3e",
    "hex",
  );
  handler = () => new Response(bytes, { status: 200, headers: { "content-type": "text/html; charset=shift_jis" } });
  assert.equal((await fetchOgp("https://example.com/sjis"))?.title, "日本語テスト");
});

test("自サイトは対象から外し、リンク数の上限を守る", async () => {
  handler = (url) => page(`<meta property="og:title" content="${url.pathname}">`);
  const ogps = await fetchOgps(
    [
      "https://site.test/a",
      "https://www.site.test/b",
      "https://other.test/1",
      "https://other.test/2",
      "https://other.test/3",
    ],
    { excludeHost: "site.test", limit: 2 },
  );
  assert.equal(ogps.size, 2);
  assert.ok(ogps.has("https://other.test/1") && ogps.has("https://other.test/2"));
  assert.ok(!ogps.has("https://other.test/3"));
  assert.ok(!ogps.has("https://site.test/a"));
  assert.ok(!ogps.has("https://www.site.test/b"));
});

test("同じ URL は 1 回だけ取得する", async () => {
  handler = (url) => page(`<meta property="og:title" content="${url.pathname}">`);
  await fetchOgps(["https://other.test/x", "https://other.test/x"]);
  assert.equal(calls.filter((url) => url === "https://other.test/x").length, 1);
});

// Cache API の代わりに使う、メモリ上の簡易キャッシュ
function installMemoryCache(t: TestContext): Map<string, { body: string; init: ResponseInit }> {
  const store = new Map<string, { body: string; init: ResponseInit }>();
  const memoryCache = {
    async match(key: string) {
      const hit = store.get(key);
      return hit && new Response(hit.body, hit.init);
    },
    async put(key: string, response: Response) {
      store.set(key, { body: await response.text(), init: { status: response.status, headers: response.headers } });
    },
  };
  Object.defineProperty(globalThis, "caches", { value: { default: memoryCache }, configurable: true });
  t.after(() => {
    delete (globalThis as { caches?: unknown }).caches;
  });
  return store;
}

function cacheControlOf(stored: { init: ResponseInit } | undefined): string {
  return new Headers(stored?.init.headers).get("cache-control") ?? "";
}

test("リダイレクト先が自サイトなら取得しない", async () => {
  handler = (url) =>
    url.hostname === "example.com"
      ? new Response(null, { status: 302, headers: { location: "https://rikiyaota.kyoto/x" } })
      : page(`<meta property="og:title" content="自サイト">`);
  const ogp = await fetchOgp("https://example.com/start", undefined, {
    budget: { count: 0 },
    excludeHost: "rikiyaota.kyoto",
  });
  assert.equal(ogp, null);
  assert.deepEqual(calls, ["https://example.com/start"], "自サイトへは要求しない");
});

test("取得した OGP は URL ごとにキャッシュし、次回は取りに行かない", async (t) => {
  installMemoryCache(t);
  handler = () => page(`<meta property="og:title" content="キャッシュ対象">`);
  assert.equal((await fetchOgp("https://example.com/cached"))?.title, "キャッシュ対象");
  assert.equal(calls.length, 1);

  assert.equal((await fetchOgp("https://example.com/cached"))?.title, "キャッシュ対象");
  assert.equal(calls.length, 1, "2 回目は取得しない");
});

test("保存する応答に保持時間 (Cache-Control) を付ける", async (t) => {
  const store = installMemoryCache(t);
  const key = (url: string) => `https://ogp.invalid/${encodeURIComponent(url)}`;

  handler = () => page(`<meta property="og:title" content="x">`);
  await fetchOgp("https://example.com/ok");
  assert.match(cacheControlOf(store.get(key("https://example.com/ok"))), /max-age=86400/);

  handler = () => new Response("nope", { status: 404 });
  await fetchOgp("https://example.com/ng");
  assert.match(cacheControlOf(store.get(key("https://example.com/ng"))), /max-age=3600/);
});

test("ページ全体の時間切れで諦めたリンクはキャッシュしない", async (t) => {
  const store = installMemoryCache(t);
  handler = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  await fetchOgps(["https://example.com/slow1", "https://example.com/slow2"], { budgetMs: 50 });
  assert.equal(store.size, 0, "打ち切っただけのリンクは失敗としてキャッシュしない");
});

test("長い属性名のメタタグが大量にあっても走査は極端に遅くならない", () => {
  const tag = `<meta ${"a".repeat(2000)}>`;
  const pathological = tag.repeat(Math.ceil((500 * 1024) / tag.length));
  const started = performance.now();
  parseOgp(pathological, "https://example.com/");
  assert.ok(performance.now() - started < 1000, "入力サイズに対してほぼ比例する");
});
