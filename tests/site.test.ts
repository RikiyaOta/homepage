import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import type { Event, EventTemplate } from "nostr-tools";
import worker, { type Env } from "../src/index.ts";
import { startMockRelay, type MockRelay } from "./mock-relay.ts";

// テスト専用の鍵。本番のアカウントとは無関係
const SECRET_KEY = new Uint8Array(32).fill(1);
const PUBKEY = getPublicKey(SECRET_KEY);
const NPUB = npubEncode(PUBKEY);
const BASE_TIME = Math.floor(Date.UTC(2026, 8, 1) / 1000);

function sign(template: Partial<EventTemplate> & Pick<EventTemplate, "kind" | "content">): Event {
  return finalizeEvent({ created_at: BASE_TIME, tags: [], ...template }, SECRET_KEY);
}

// 通常投稿 25 件 + リプライ 3 件 + 本文に HTML を含む投稿 1 件
const events: Event[] = [
  sign({
    kind: 0,
    content: JSON.stringify({ about: "テスト用のプロフィールです。<b>太字</b>", picture: "https://example.com/me.jpg" }),
  }),
];
for (let i = 0; i < 25; i++) {
  events.push(sign({ kind: 1, created_at: BASE_TIME + i * 60, content: `テスト投稿 ${i}` }));
}
const root = events[1];
for (let i = 0; i < 3; i++) {
  events.push(
    sign({
      kind: 1,
      created_at: BASE_TIME + i * 60 + 30,
      content: `これはリプライ ${i}`,
      tags: [["e", root.id, "", "root"]],
    }),
  );
}
events.push(
  sign({
    kind: 1,
    created_at: BASE_TIME + 3600,
    content: "<script>alert(1)</script> https://example.com/a.png https://example.com/page",
  }),
  sign({
    kind: 1,
    created_at: BASE_TIME + 3500,
    content:
      "動画 https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s ショート https://youtube.com/shorts/abcdefghijk " +
      "長い URL https://example.com/articles/2026/11/a-very-long-article-title-for-testing?ref=nostr",
  }),
);

let relay: MockRelay;
let secondRelay: MockRelay;
let silentRelay: MockRelay;
let slowRelay: MockRelay;

// 外部サイトに実際にアクセスしないよう、OGP 取得の fetch を差し替える (疑似リレーと同じ考え方)。
// ogp.test ドメインだけ仮の HTML を返し、それ以外は 404 にして URL 表示へのフォールバックを試す
const OGP_PAGES: Record<string, string> = {
  "/article": `<!doctype html><html><head>
    <meta property="og:title" content="記事のタイトル" />
    <meta property="og:description" content="記事の説明 &amp; 補足" />
    <meta property="og:site_name" content="例のサイト" />
    <meta property="og:image" content="/cover.png" />
    </head><body>本文</body></html>`,
  // og:title も <title> もないページ。カードにはしない
  "/notitle": `<!doctype html><html><head>
    <meta name="description" content="説明だけ" />
    </head><body>本文</body></html>`,
  "/inline": `<!doctype html><html><head>
    <meta property="og:title" content="文中のリンク" />
    </head><body>本文</body></html>`,
};

const realFetch = globalThis.fetch;
// スタブが受けた URL。自サイトや文中のリンクを取得していないことの確認に使う
const fetched: string[] = [];

function installOgpStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    fetched.push(url.href);
    if (url.hostname !== "ogp.test") return new Response("offline", { status: 404 });
    const body = OGP_PAGES[url.pathname] ?? (/^\/n\/\d+$/.test(url.pathname) ? ogpPage(url.pathname) : undefined);
    if (!body) return new Response("not found", { status: 404 });
    return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
}

function ogpPage(path: string): string {
  return `<!doctype html><html><head><meta property="og:title" content="ページ ${path}" /></head><body>本文</body></html>`;
}

// 遅いリレーにだけ届いている投稿 (クライアントが一部のリレーにしか送れなかった場合の再現)
const slowOnlyEvent = sign({ kind: 1, created_at: BASE_TIME + 7200, content: "遅いリレーにだけある投稿" });

before(async () => {
  installOgpStub();
  relay = await startMockRelay(events);
  secondRelay = await startMockRelay(events);
  silentRelay = await startMockRelay([], { silent: true });
  slowRelay = await startMockRelay([slowOnlyEvent], { delayMs: 300 });
});

after(async () => {
  globalThis.fetch = realFetch;
  await Promise.all([relay.close(), secondRelay.close(), silentRelay.close(), slowRelay.close()]);
});

const ctx = { waitUntil() {} };

function get(path: string, env: Env = { NOSTR_NPUB: NPUB, NOSTR_RELAYS: relay.url }, host = "rikiyaota.kyoto") {
  return worker.fetch(new Request(`https://${host}${path}`), env, ctx);
}

function countPosts(body: string): number {
  return body.match(/<li><a class="date"/g)?.length ?? 0;
}

describe("トップページ", () => {
  test("プロフィール画像・名前・自己紹介・リンクを表示する", async () => {
    const res = await get("/");
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /<title>RikiyaOta<\/title>/);
    assert.match(body, /<img class="avatar" src="https:\/\/example\.com\/me\.jpg"/);
    assert.match(body, /<p class="bio">テスト用のプロフィールです。&lt;b&gt;太字&lt;\/b&gt;<\/p>/);
    assert.ok(body.includes(`href="https://nosta.me/${NPUB}"`));
    assert.ok(body.includes('href="https://github.com/RikiyaOta"'));
  });

  test("投稿の日付は primal.net の投稿ページへのリンクになる", async () => {
    const body = await (await get("/")).text();
    assert.match(
      body,
      /<li><a class="date" href="https:\/\/primal\.net\/e\/nevent1[0-9a-z]+"/,
    );
  });

  test("検索エンジンに載せない指定とセキュリティヘッダーを付ける", async () => {
    const res = await get("/");
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.match(await res.text(), /<meta name="robots" content="noindex" \/>/);
  });

  test("リプライを除いた投稿を新しい順に 20 件表示し、前の投稿へリンクする", async () => {
    const body = await (await get("/")).text();
    assert.equal(countPosts(body), 20);
    assert.ok(!body.includes("これはリプライ"));
    assert.ok(body.indexOf("テスト投稿 24") < body.indexOf("テスト投稿 23"));
    assert.match(body, /href="https:\/\/primal\.net\/e\/nevent1/);
    assert.match(body, />9月1日<\/time>|>2026年9月1日<\/time>/);

    const next = body.match(/href="(\/\?until=\d+)"/);
    assert.ok(next, "「もっと前の投稿」へのリンクがある");
    assert.ok(!body.includes(">最新の投稿へ<"), "最初のページには「最新の投稿へ」がない");

    const older = await (await get(next[1])).text();
    assert.equal(countPosts(older), 7);
    assert.ok(older.includes("テスト投稿 0"));
    assert.ok(!older.includes("/?until="), "最後のページには「もっと前の投稿」がない");
    assert.ok(older.includes('<a href="/">最新の投稿へ</a>'), "前のページには「最新の投稿へ」がある");
  });

  test("本文の HTML はエスケープし、URL はリンクや画像にする", async () => {
    const body = await (await get("/")).text();
    assert.ok(!body.includes("<script>alert(1)</script>"));
    assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.match(body, /<img src="https:\/\/example\.com\/a\.png"/);
    assert.match(body, /<a href="https:\/\/example\.com\/page" rel="nofollow noopener">example\.com\/page<\/a>/);
  });

  test("YouTube の URL はプレーヤーを埋め込み、長い URL は短くして表示する", async () => {
    const res = await get("/");
    const body = await res.text();
    assert.match(body, /<iframe\s+class="youtube"\s+src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?start=90"/);
    assert.match(body, /<iframe\s+class="youtube shorts"\s+src="https:\/\/www\.youtube-nocookie\.com\/embed\/abcdefghijk"/);
    assert.ok(!body.includes(">https://www.youtube.com/watch"), "YouTube の URL 自体は表示しない");
    assert.match(
      body,
      /<a href="https:\/\/example\.com\/articles\/2026\/11\/a-very-long-article-title-for-testing\?ref=nostr" rel="nofollow noopener">example\.com\/articles\/2026\/11\/a-very-lon…<\/a>/,
    );
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-src https:\/\/www\.youtube-nocookie\.com/);
  });

  test("先に応答したリレーで打ち切らず、遅いリレーの投稿もマージする", async () => {
    const res = await get("/", {
      NOSTR_NPUB: NPUB,
      NOSTR_RELAYS: [relay.url, secondRelay.url, slowRelay.url].join(","),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(countPosts(body), 20);
    assert.ok(body.includes("遅いリレーにだけある投稿"));
    assert.ok(body.includes("テスト投稿 24"), "他のリレーの投稿も表示する");
  });

  test("応答しないリレーはタイムアウトで打ち切り、応答したリレーの投稿を表示する", async () => {
    const started = Date.now();
    const res = await get("/", {
      NOSTR_NPUB: NPUB,
      NOSTR_RELAYS: [relay.url, silentRelay.url].join(","),
    });
    assert.equal(res.status, 200);
    assert.equal(countPosts(await res.text()), 20);
    assert.ok(Date.now() - started < 5000, "タイムアウト (3 秒) で打ち切っている");
  });

  test("リレーに接続できないときは 503 を返し、キャッシュさせない", async () => {
    const res = await get("/", { NOSTR_NPUB: NPUB, NOSTR_RELAYS: "ws://127.0.0.1:1" });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(await res.text(), /投稿を取得できませんでした/);
  });
});

describe("OGP カード", () => {
  let ogpRelay: MockRelay;

  before(async () => {
    ogpRelay = await startMockRelay([
      sign({ kind: 0, content: JSON.stringify({ about: "テスト用のプロフィール" }) }),
      sign({ kind: 1, created_at: BASE_TIME + 90, content: "カードの説明\nhttps://ogp.test/article" }),
      sign({ kind: 1, created_at: BASE_TIME + 80, content: "文中のリンク https://ogp.test/inline です" }),
      sign({ kind: 1, created_at: BASE_TIME + 70, content: "取得できない\nhttps://ogp.test/missing" }),
      sign({ kind: 1, created_at: BASE_TIME + 60, content: "タイトルなし\nhttps://ogp.test/notitle" }),
      sign({ kind: 1, created_at: BASE_TIME + 50, content: "画像\nhttps://ogp.test/photo.png" }),
      sign({ kind: 1, created_at: BASE_TIME + 40, content: "自サイト\nhttps://rikiyaota.kyoto/page" }),
    ]);
  });

  after(async () => {
    await ogpRelay.close();
  });

  const fetchPage = () =>
    worker.fetch(new Request("https://rikiyaota.kyoto/"), { NOSTR_NPUB: NPUB, NOSTR_RELAYS: ogpRelay.url }, ctx);

  test("単独の行にあるリンクは OGP をカードで表示する", async () => {
    const body = await (await fetchPage()).text();
    assert.match(body, /<a class="card" href="https:\/\/ogp\.test\/article" rel="nofollow noopener">/);
    assert.match(body, /<span class="card-site">例のサイト<\/span>/);
    assert.match(body, /<span class="card-title">記事のタイトル<\/span>/);
    assert.match(body, /<span class="card-desc">記事の説明 &amp; 補足<\/span>/);
    // 相対 URL の og:image はページの URL を基準に解決する
    assert.match(body, /<img class="card-image" src="https:\/\/ogp\.test\/cover\.png" alt="" loading="lazy" \/>/);
  });

  test("文の途中のリンクはカードにせず、取得もしない", async () => {
    fetched.length = 0;
    const body = await (await fetchPage()).text();
    assert.match(body, /<a href="https:\/\/ogp\.test\/inline" rel="nofollow noopener">ogp\.test\/inline<\/a>/);
    assert.ok(!body.includes('class="card" href="https://ogp.test/inline"'), "カードにしない");
    assert.ok(!fetched.includes("https://ogp.test/inline"), "文中のリンクは取得しない");
  });

  test("OGP を取得できないリンクは今まで通り短い URL で表示する", async () => {
    const body = await (await fetchPage()).text();
    assert.match(body, /<a href="https:\/\/ogp\.test\/missing" rel="nofollow noopener">ogp\.test\/missing<\/a>/);
    assert.ok(!body.includes('class="card" href="https://ogp.test/missing"'));
  });

  test("タイトルが取れないページはカードにしない", async () => {
    const body = await (await fetchPage()).text();
    assert.match(body, /<a href="https:\/\/ogp\.test\/notitle" rel="nofollow noopener">ogp\.test\/notitle<\/a>/);
    assert.ok(!body.includes('class="card" href="https://ogp.test/notitle"'));
  });

  test("画像 URL にはカードを付けない", async () => {
    const body = await (await fetchPage()).text();
    assert.match(body, /<a href="https:\/\/ogp\.test\/photo\.png" rel="nofollow noopener"\s+><img src="https:\/\/ogp\.test\/photo\.png"/);
    assert.ok(!body.includes('class="card" href="https://ogp.test/photo.png"'));
  });

  test("自サイトへのリンクは取得しない", async () => {
    fetched.length = 0;
    const body = await (await fetchPage()).text();
    assert.match(body, /<a href="https:\/\/rikiyaota\.kyoto\/page" rel="nofollow noopener">rikiyaota\.kyoto\/page<\/a>/);
    assert.ok(!fetched.some((url) => url.startsWith("https://rikiyaota.kyoto")), "自サイトは取得しない");
  });

  test("1 ページで取得するリンク数に上限がある", async () => {
    const links = Array.from({ length: 25 }, (_, i) => `https://ogp.test/n/${i}`).join("\n");
    const limitRelay = await startMockRelay([
      sign({ kind: 0, content: JSON.stringify({ about: "上限テスト" }) }),
      sign({ kind: 1, content: links }),
    ]);
    try {
      fetched.length = 0;
      const res = await worker.fetch(
        new Request("https://rikiyaota.kyoto/"),
        { NOSTR_NPUB: NPUB, NOSTR_RELAYS: limitRelay.url },
        ctx,
      );
      const body = await res.text();
      assert.equal(body.match(/<a class="card"/g)?.length ?? 0, 20);
      assert.equal(fetched.filter((url) => url.includes("/n/")).length, 20);
    } finally {
      await limitRelay.close();
    }
  });
});

describe("その他のルート", () => {
  test("NIP-05 の JSON を CORS 付きで返す", async () => {
    const res = await get("/.well-known/nostr.json");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const json = (await res.json()) as { names: Record<string, string> };
    assert.equal(json.names._, PUBKEY);
  });

  test("www 付きのアクセスは www なしへリダイレクトする", async () => {
    const res = await get("/?until=1", undefined, "www.rikiyaota.kyoto");
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), "https://rikiyaota.kyoto/?until=1");
  });

  test("存在しないページは 404", async () => {
    const res = await get("/posts/old-article");
    assert.equal(res.status, 404);
    assert.match(await res.text(), /ページが見つかりませんでした/);
  });
});

describe("キャッシュ", () => {
  // Cloudflare の Cache API (caches.default) の代わりに使う、メモリ上の簡易キャッシュ
  class MemoryCache {
    store = new Map<string, { body: string; init: ResponseInit }>();
    async match(key: string) {
      const hit = this.store.get(key);
      return hit && new Response(hit.body, hit.init);
    }
    async put(key: string, response: Response) {
      this.store.set(key, {
        body: await response.text(),
        init: { status: response.status, headers: response.headers },
      });
    }
  }

  test("5 分以内はキャッシュを返し、過ぎたら作り直したページを返す", async (t) => {
    const cache = new MemoryCache();
    Object.defineProperty(globalThis, "caches", { value: { default: cache }, configurable: true });
    t.after(() => {
      delete (globalThis as { caches?: unknown }).caches;
    });
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 1) });

    const liveEvents = [...events];
    const liveRelay = await startMockRelay(liveEvents);
    t.after(() => liveRelay.close());

    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const env = { NOSTR_NPUB: NPUB, NOSTR_RELAYS: liveRelay.url };
    const fetchPosts = async () => {
      const res = await worker.fetch(new Request("https://rikiyaota.kyoto/"), env, ctx);
      await Promise.all(pending.splice(0));
      return res.text();
    };

    assert.ok((await fetchPosts()).includes("テスト投稿 24"));

    // 新しい投稿をしても、5 分以内はキャッシュのまま
    liveEvents.push(sign({ kind: 1, created_at: BASE_TIME + 7200, content: "新しい投稿" }));
    t.mock.timers.tick(60 * 1000);
    assert.ok(!(await fetchPosts()).includes("新しい投稿"));

    // 5 分を過ぎた最初のアクセスで、新しい投稿を含むページを返す
    t.mock.timers.tick(5 * 60 * 1000);
    assert.ok((await fetchPosts()).includes("新しい投稿"));
  });

  test("5 分を過ぎていても、リレーから取得できなければ古いキャッシュを返す", async (t) => {
    const cache = new MemoryCache();
    Object.defineProperty(globalThis, "caches", { value: { default: cache }, configurable: true });
    t.after(() => {
      delete (globalThis as { caches?: unknown }).caches;
    });
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 1) });

    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const fetchPage = async (relays: string) => {
      const res = await worker.fetch(
        new Request("https://rikiyaota.kyoto/"),
        { NOSTR_NPUB: NPUB, NOSTR_RELAYS: relays },
        ctx,
      );
      await Promise.all(pending.splice(0));
      return res;
    };

    assert.equal((await fetchPage(relay.url)).status, 200);

    t.mock.timers.tick(10 * 60 * 1000);
    const res = await fetchPage("ws://127.0.0.1:1");
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes("テスト投稿 24"));
  });

  test("リレーから取得できなかった結果はキャッシュしない", async (t) => {
    const cache = new MemoryCache();
    Object.defineProperty(globalThis, "caches", { value: { default: cache }, configurable: true });
    t.after(() => {
      delete (globalThis as { caches?: unknown }).caches;
    });

    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const res = await worker.fetch(
      new Request("https://rikiyaota.kyoto/"),
      { NOSTR_NPUB: NPUB, NOSTR_RELAYS: "ws://127.0.0.1:1" },
      ctx,
    );
    await Promise.all(pending);
    assert.equal(res.status, 503);
    assert.equal(cache.store.size, 0);
  });
});
