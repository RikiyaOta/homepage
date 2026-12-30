import { config } from "./config.ts";
import type { Html } from "./html.ts";
import { decodeNpub, getPosts, getProfile } from "./nostr.ts";
import { fetchOgps } from "./ogp.ts";
import { homePage, layout, notFoundPage, postLinks } from "./pages.ts";
import {
  isFresh,
  readSnapshot,
  refreshSnapshot,
  snapshotOgps,
  type Snapshot,
  type SnapshotStorage,
} from "./snapshot.ts";

export interface Env {
  // トップページの作り置きを置く KV。なければリレーから直接取得する
  SNAPSHOT?: SnapshotStorage;
  // 以下は本番では設定しない。テストやローカル確認で取得先を差し替えるためのもの
  NOSTR_RELAYS?: string;
  NOSTR_NPUB?: string;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

interface Site {
  npub: string;
  pubkey: string;
  relays: string[];
}

interface Rendered {
  body: Html;
  status: number;
  // リレーから取得できたときだけキャッシュする (失敗した結果を配り続けないため)
  cacheable: boolean;
}

// この秒数を過ぎたキャッシュは使わず、作り直したページを返す
const FRESH_SECONDS = 300;
// リレーから取得できなかったときの予備として、キャッシュに保持しておく最長の秒数
const STALE_SECONDS = 60 * 60 * 24;
const BROWSER_MAX_AGE = 60;
const RENDERED_AT = "X-Rendered-At";
// 作り置きから表示したときに、その作成日時を入れる (動作確認用)
const SNAPSHOT_AT = "X-Snapshot-At";

const COMMON_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; img-src https:; media-src https:; frame-src https://www.youtube-nocookie.com; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // 検索エンジンに載せない
  "X-Robots-Tag": "noindex",
};

export default {
  // 5 分ごとの定期実行 (wrangler.jsonc の triggers)。失敗すると Cloudflare の管理画面にエラーとして残る
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    if (!env.SNAPSHOT) throw new Error("KV (SNAPSHOT) が設定されていません");
    const { relays, pubkey } = siteFromEnv(env);
    await refreshSnapshot(env.SNAPSHOT, { relays, pubkey, excludeHost: config.host });
  },

  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const url = new URL(request.url);

    // www 付きのアクセスは www なしへ寄せる
    if (url.hostname.startsWith("www.")) {
      url.hostname = url.hostname.slice("www.".length);
      return Response.redirect(url.toString(), 301);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const site = siteFromEnv(env);

    switch (url.pathname) {
      case "/": {
        const until = parseUntil(url.searchParams.get("until"));
        // 最新のページは作り置きから表示する。古い投稿のページは作り置きしない
        const snapshot = until ? null : await readSnapshot(env.SNAPSHOT, site.pubkey);
        if (snapshot && isFresh(snapshot)) return snapshotResponse(snapshot, site);

        const key = `${url.origin}/${until ? `?until=${until}` : ""}`;
        return cached(key, ctx, async () => {
          const [profile, posts] = await Promise.all([
            getProfile(site.relays, site.pubkey),
            getPosts(site.relays, site.pubkey, until),
          ]);
          // 定期実行が止まっていてリレーにもつながらないときは、古い作り置きで代用する
          if (snapshot && !(posts.ok && profile.ok)) return renderSnapshot(snapshot, site);
          // 投稿に貼られたリンクの OGP を集める。取れなかったリンクは URL 表示のままになる
          const ogps = posts.ok
            ? await fetchOgps(posts.data.posts.flatMap((post) => postLinks(post)), { excludeHost: url.hostname })
            : new Map();
          const body = homePage({
            profile: profile.data,
            npub: site.npub,
            page: posts.ok ? posts.data : null,
            isFirstPage: !until,
            ogps,
          });
          return {
            body: layout({ profile: profile.data, body }),
            status: posts.ok ? 200 : 503,
            // 自己紹介か投稿のどちらかが取れなかったページは、次のアクセスで作り直す
            cacheable: posts.ok && profile.ok,
          };
        });
      }

      case "/.well-known/nostr.json":
        return nostrJson(site);

      default:
        return htmlResponse({
          body: layout({ title: "404", profile: null, body: notFoundPage() }),
          status: 404,
          cacheable: false,
        });
    }
  },
};

function renderSnapshot(snapshot: Snapshot, site: Site): Rendered {
  const { profile, page } = snapshot;
  const body = homePage({ profile, npub: site.npub, page, isFirstPage: true, ogps: snapshotOgps(snapshot) });
  return { body: layout({ profile, body }), status: 200, cacheable: isFresh(snapshot) };
}

function snapshotResponse(snapshot: Snapshot, site: Site): Response {
  const response = htmlResponse(renderSnapshot(snapshot, site));
  response.headers.set(SNAPSHOT_AT, new Date(snapshot.savedAt).toISOString());
  return response;
}

function siteFromEnv(env: Env): Site {
  const npub = env.NOSTR_NPUB || config.npub;
  const relays = env.NOSTR_RELAYS
    ? env.NOSTR_RELAYS.split(",").map((r) => r.trim()).filter(Boolean)
    : config.relays;
  return { npub, pubkey: decodeNpub(npub), relays };
}

function parseUntil(value: string | null): number | undefined {
  const until = Number(value);
  return Number.isSafeInteger(until) && until > 0 ? until : undefined;
}

function htmlResponse(rendered: Rendered): Response {
  return new Response(rendered.body.toString(), {
    status: rendered.status,
    headers: {
      ...COMMON_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": rendered.cacheable ? `public, max-age=${BROWSER_MAX_AGE}` : "no-store",
    },
  });
}

// NIP-05: 名前を "_" にすると、識別子がドメインそのもの (_@example.com → example.com) として表示される
function nostrJson(site: Site): Response {
  const body = { names: { _: site.pubkey }, relays: { [site.pubkey]: site.relays } };
  return new Response(JSON.stringify(body), {
    headers: {
      ...COMMON_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600",
      // ブラウザ上の Nostr クライアントから取得されるため CORS 許可が必須
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// Cloudflare のデータセンターごとのキャッシュ (Cache API)。
// 5 分以内ならキャッシュを返し、過ぎていたら作り直したページを返す。
// 作り直しに失敗したときだけ、古いキャッシュで代用する (stale-if-error)。
// Node で動かすテストなど、Cache API がない環境では毎回作る。
async function cached(key: string, ctx: Context, render: () => Promise<Rendered>): Promise<Response> {
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
  if (!cache) return htmlResponse(await render());

  const hit = await cache.match(key);
  if (hit) {
    const age = (Date.now() - Number(hit.headers.get(RENDERED_AT))) / 1000;
    if (age < FRESH_SECONDS) return fromCache(hit);
  }

  const rendered = await render();
  if (!rendered.cacheable && hit) return fromCache(hit);
  ctx.waitUntil(store(cache, key, rendered));
  return htmlResponse(rendered);
}

function fromCache(hit: Response): Response {
  const response = new Response(hit.body, hit);
  response.headers.set("Cache-Control", `public, max-age=${BROWSER_MAX_AGE}`);
  response.headers.delete(RENDERED_AT);
  return response;
}

async function store(cache: Cache, key: string, rendered: Rendered): Promise<void> {
  if (!rendered.cacheable) return;
  const response = htmlResponse(rendered);
  response.headers.set("Cache-Control", `public, max-age=${STALE_SECONDS}`);
  response.headers.set(RENDERED_AT, String(Date.now()));
  await cache.put(key, response);
}
