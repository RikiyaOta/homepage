// トップページの作り置き (定期実行 → KV → 表示) のテスト。リレーと外部サイトは偽物を使う
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import type { Event } from "nostr-tools";
import worker, { type Env } from "../src/index.ts";
import { startMockRelay, type MockRelay } from "./mock-relay.ts";

const SECRET_KEY = new Uint8Array(32).fill(1);
const NPUB = npubEncode(getPublicKey(SECRET_KEY));
const START = Date.UTC(2026, 9, 1);
const MINUTE = 60 * 1000;
const DOWN = "ws://127.0.0.1:1";
const ctx = { waitUntil: () => {} };

const sign = (kind: number, content: string, offset = 0): Event =>
  finalizeEvent({ kind, content, tags: [], created_at: START / 1000 + offset }, SECRET_KEY);

class MemoryKV {
  store = new Map<string, string>();
  async get(key: string): Promise<unknown> {
    const value = this.store.get(key);
    return value === undefined ? null : JSON.parse(value);
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
}

const realFetch = globalThis.fetch;
let events: Event[];
let relay: MockRelay;
let kv: MemoryKV;
let fetched: string[];

beforeEach(async () => {
  events = [
    sign(0, JSON.stringify({ about: "自己紹介" })),
    sign(1, "最初の投稿\nhttps://ogp.test/ok"),
    sign(1, "失敗\nhttps://ogp.test/ng", 1),
    sign(1, "自分\nhttps://rikiyaota.kyoto/x", 2),
  ];
  relay = await startMockRelay(events);
  kv = new MemoryKV();
  fetched = [];
  globalThis.fetch = (async (input: string) => {
    fetched.push(input);
    return input.endsWith("/ok")
      ? new Response("<title>記事のタイトル</title>", { headers: { "content-type": "text/html" } })
      : new Response("", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await relay.close();
});

const env = (relays: string): Env => ({ SNAPSHOT: kv, NOSTR_NPUB: NPUB, NOSTR_RELAYS: relays });
const cron = (relays = relay.url) => worker.scheduled({}, env(relays));
const open = (relays: string, path = "/") =>
  worker.fetch(new Request(`https://rikiyaota.kyoto${path}`), env(relays), ctx);

test("定期実行のあとは、リレーにもリンク先にも接続せずに表示する", async () => {
  await cron();
  fetched.length = 0;
  const res = await open(DOWN);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("x-snapshot-at"));
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.ok(body.includes("自己紹介") && body.includes("最初の投稿"));
  assert.ok(body.includes('<span class="card-title">記事のタイトル</span>'));
  assert.deepEqual(fetched, []);
});

test("作り置きから出すページは、リレーから直接作ったページと同じ", async () => {
  const live = await (await open(relay.url)).text();
  await cron();
  assert.equal(await (await open(DOWN)).text(), live);
});

test("作り置きがないときと 15 分以上古いときは、リレーから直接取得する", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const first = await open(relay.url);
  assert.equal(first.headers.get("x-snapshot-at"), null);
  assert.ok((await first.text()).includes("最初の投稿"));

  await cron();
  events.push(sign(1, "新しい投稿", 10));
  t.mock.timers.tick(14 * MINUTE);
  assert.ok(!(await (await open(relay.url)).text()).includes("新しい投稿"));
  t.mock.timers.tick(MINUTE);
  assert.ok((await (await open(relay.url)).text()).includes("新しい投稿"));
});

test("定期実行もリレーも止まっていたら、古い作り置きで代用する", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  await cron();
  t.mock.timers.tick(60 * MINUTE);
  const res = await open(DOWN);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("最初の投稿"));
});

test("リレーから取得できなければ、前回の作り置きを残してエラーにする", async () => {
  await cron();
  const before = kv.store.get("home");
  await assert.rejects(cron(DOWN), /リレーから取得できなかった/);
  assert.equal(kv.store.get("home"), before);
});

test("KV が読めなくても表示できる", async () => {
  const broken = { get: () => Promise.reject(new Error("KV")), put: () => Promise.reject(new Error("KV")) };
  const res = await worker.fetch(
    new Request("https://rikiyaota.kyoto/"),
    { ...env(relay.url), SNAPSHOT: broken },
    ctx,
  );
  assert.equal(res.status, 200);
});

test("OGP は成功を 1 日、失敗を 1 時間使い回し、自サイトは取得しない", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  await cron();
  assert.deepEqual(fetched.splice(0).sort(), ["https://ogp.test/ng", "https://ogp.test/ok"]);
  t.mock.timers.tick(5 * MINUTE);
  await cron();
  assert.deepEqual(fetched.splice(0), []);
  t.mock.timers.tick(60 * MINUTE);
  await cron();
  assert.deepEqual(fetched.splice(0), ["https://ogp.test/ng"]);
  t.mock.timers.tick(24 * 60 * MINUTE);
  await cron();
  assert.deepEqual(fetched.splice(0).sort(), ["https://ogp.test/ng", "https://ogp.test/ok"]);
});

test("検証済みの投稿は署名の検証を省くが、中身のすり替えは見抜く", async () => {
  await cron();
  const post = JSON.parse(JSON.stringify(events[1])) as Event;
  const other = JSON.parse(JSON.stringify(events[2])) as Event;
  // 署名だけ壊した投稿: 検証を省いていれば残る (本文は検証済みの ID と一致する)
  events[1] = { ...post, sig: "0".repeat(128) };
  // ID はそのままで本文をすり替えた投稿
  events[2] = { ...other, content: "すり替えた本文" };
  // 初めて見る投稿は必ず署名を検証する
  events.push({ ...JSON.parse(JSON.stringify(sign(1, "署名が不正な投稿", 20))), sig: "0".repeat(128) });
  await cron();
  const body = await (await open(DOWN)).text();
  assert.ok(body.includes("最初の投稿"));
  assert.ok(!body.includes("すり替えた本文"));
  assert.ok(!body.includes("署名が不正な投稿"));
});

test("古い投稿のページは作り置きを使わない", async () => {
  await cron();
  const res = await open(relay.url, `/?until=${START / 1000}`);
  assert.equal(res.headers.get("x-snapshot-at"), null);
  assert.ok(!(await res.text()).includes("失敗"));
});
