// 投稿に貼られたリンク先の OGP (Open Graph Protocol) を取得してカード表示に使う。
// 外部サイトへの HTTP 要求になるので、待ち時間・取得サイズ・取得回数・1 ページの合計時間に上限を設ける。

import { safeUrl } from "./html.ts";

export interface Ogp {
  // リンク先の URL (リダイレクト前。href は投稿に書かれた URL をそのまま使う)
  url: string;
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
}

// 1 つのリンクの待ち時間
const REQUEST_TIMEOUT_MS = 4000;
// リダイレクトは 1 リンクあたりこの回数まで。途中のホストも検査する
const MAX_REDIRECTS = 3;
// 1 ページで取りに行くリンク数
const MAX_LINKS = 20;
// 1 ページで発生させる HTTP 要求 (リダイレクトを含む) の総数。
// Cloudflare の無料プランはサブリクエストが 50 回までなので、リレー接続の分を残して抑える
const MAX_REQUESTS = 30;
// 1 ページの合計時間。これを過ぎたリンクはカードを諦めて URL 表示に落とす
const TOTAL_BUDGET_MS = 5000;
const CONCURRENCY = 5;

// ページ全体を読み込まないように、先頭だけを見る
const MAX_BYTES = 512 * 1024;
// meta タグを探す範囲を </head> までに区切り、そこから先は見ない
const MAX_HEAD_BYTES = 256 * 1024;
// 1 つの meta タグの最大長。閉じないタグで走査が伸びるのを防ぐ
const MAX_TAG_LENGTH = 2048;
// 走査する meta タグの最大数。走査量を入力サイズによらず一定に抑える
const MAX_META_TAGS = 200;
const MAX_TITLE_LENGTH = 8192;

const USER_AGENT = "Mozilla/5.0 (compatible; rikiyaota-ogp/1.0; +https://rikiyaota.kyoto/)";
const TITLE_MAX = 120;
const DESCRIPTION_MAX = 220;

// OGP は URL ごとにキャッシュする。ページのキャッシュが切れるたびに取り直すと、
// 遅いリンクで 1 ページの表示が何度も待たされるため
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// 取得できなかった結果は短めにキャッシュする (一時的な失敗を長く引きずらない)
const FAILURE_TTL_MS = 60 * 60 * 1000;
const CACHED_AT_HEADER = "X-Ogp-Cached-At";
const CACHE_KEY_PREFIX = "https://ogp.invalid/";

interface RequestBudget {
  count: number;
}

export interface OgpOptions {
  budgetMs?: number;
  limit?: number;
  // リクエストを受けたサイト自身のホスト。自分自身を呼び出さないように OGP 取得の対象から外す
  excludeHost?: string;
}

// 複数のリンクをまとめて取得する。同じ URL は 1 回だけ、上限まで。
export async function fetchOgps(urls: string[], options: OgpOptions = {}): Promise<Map<string, Ogp>> {
  const { budgetMs = TOTAL_BUDGET_MS, limit = MAX_LINKS, excludeHost } = options;
  const unique = [...new Set(urls)].filter((url) => !isSameHost(url, excludeHost)).slice(0, limit);
  const result = new Map<string, Ogp>();
  const budget: RequestBudget = { count: 0 };
  const deadline = Date.now() + budgetMs;
  let index = 0;

  const run = async () => {
    while (index < unique.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || budget.count >= MAX_REQUESTS) return;
      const url = unique[index++];
      const ogp = await fetchOgp(url, Math.min(REQUEST_TIMEOUT_MS, remaining), budget);
      if (ogp) result.set(url, ogp);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, unique.length) }, run));
  return result;
}

// 1 つの URL から OGP を取得する。タイトルが取れなければ null (呼び出し側は URL 表示に落とす)
export async function fetchOgp(
  url: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  budget: RequestBudget = { count: 0 },
): Promise<Ogp | null> {
  const cached = await readCached(url);
  if (cached !== undefined) return cached;

  const ogp = await requestOgp(url, timeoutMs, budget);
  // 書き込みを待たずに返すと、レスポンス返却時に取り消されることがある
  await writeCached(url, ogp);
  return ogp;
}

async function requestOgp(url: string, timeoutMs: number, budget: RequestBudget): Promise<Ogp | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const safe = safeUrl(target);
      if (!safe || isUnfetchableHost(new URL(safe))) return null;
      if (budget.count >= MAX_REQUESTS) return null;
      budget.count++;

      const response = await fetch(safe, {
        signal: controller.signal,
        // リダイレクトは自分で追い、飛び先のホストも検査する
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
      });

      if (response.status >= 300 && response.status < 400) {
        if (response.body) await response.body.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location) return null;
        try {
          target = new URL(location, safe).href;
        } catch {
          return null;
        }
        continue;
      }

      if (!response.ok) return null;
      const contentType = response.headers.get("content-type") ?? "";
      if (!/html/i.test(contentType)) return null;
      const ogp = parseOgp(decode(await readBytes(response, MAX_BYTES), contentType), safe);
      return ogp.title ? ogp : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// OGP のキャッシュ。Cloudflare の Cache API があれば使い、Node のテストなどでは毎回取りに行く
async function readCached(url: string): Promise<Ogp | null | undefined> {
  const cache = defaultCache();
  if (!cache) return undefined;
  try {
    const hit = await cache.match(`${CACHE_KEY_PREFIX}${encodeURIComponent(url)}`);
    if (!hit) return undefined;
    const age = Date.now() - Number(hit.headers.get(CACHED_AT_HEADER));
    const data = (await hit.json()) as { ogp: Ogp | null };
    const ttl = data.ogp ? CACHE_TTL_MS : FAILURE_TTL_MS;
    if (!Number.isFinite(age) || age >= ttl) return undefined;
    return data.ogp;
  } catch {
    return undefined;
  }
}

async function writeCached(url: string, ogp: Ogp | null): Promise<void> {
  const cache = defaultCache();
  if (!cache) return;
  try {
    await cache.put(
      `${CACHE_KEY_PREFIX}${encodeURIComponent(url)}`,
      new Response(JSON.stringify({ ogp }), {
        headers: { "Content-Type": "application/json", [CACHED_AT_HEADER]: String(Date.now()) },
      }),
    );
  } catch {
    // キャッシュに書けなくても取得自体は成功しているので無視する
  }
}

function defaultCache(): Cache | undefined {
  return (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
}

export function isSameHost(url: string, host: string | undefined): boolean {
  if (!host) return false;
  const safe = safeUrl(url);
  if (!safe) return false;
  return normalizeHost(new URL(safe).hostname) === normalizeHost(host);
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) {
    return new TextEncoder().encode((await response.text()).slice(0, limit));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.length) continue;
    chunks.push(value);
    size += value.length;
    if (size >= limit) {
      await reader.cancel();
      break;
    }
  }
  return concat(chunks, Math.min(size, limit));
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset + chunk.length > total) {
      out.set(chunk.subarray(0, total - offset), offset);
      break;
    }
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// 日本語サイトは UTF-8 以外 (Shift_JIS など) のこともあるので、文字コードを推定してから読む
function decode(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 2048));
  const charset =
    /charset\s*=\s*["']?\s*([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]{0,1024}charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function parseOgp(html: string, url: string): Ogp {
  const head = headRegion(html);
  const meta = parseMetaTags(head);
  const pick = (...keys: string[]) => keys.map((key) => meta.get(key)).find((value) => value);
  const title = clean(pick("og:title", "twitter:title") ?? tagText(head, "title"), TITLE_MAX);
  const description = clean(pick("og:description", "twitter:description", "description"), DESCRIPTION_MAX);
  const siteName = clean(pick("og:site_name", "application-name"), TITLE_MAX);
  // CSP が img-src https: なので、http の画像は使わない
  const image =
    absoluteHttpsUrl(pick("og:image", "og:image:url", "twitter:image", "twitter:image:src"), url) ?? undefined;
  return {
    url,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(image ? { image } : {}),
  };
}

// メタタグを探す範囲。`</head>` があればそこまで、なければ先頭の MAX_HEAD_BYTES まで
function headRegion(html: string): string {
  const end = html.search(/<\/head[\s>]/i);
  const region = end >= 0 ? html.slice(0, end) : html;
  return region.length > MAX_HEAD_BYTES ? region.slice(0, MAX_HEAD_BYTES) : region;
}

// <meta property="og:title" content="..."> を key (og:title) → content の対応にする。
// 走査は入力サイズに比例させる (引用符の中の > は許し、タグの長さに上限を設ける)。
// 同じ key が複数あれば最初のものを採用する
function parseMetaTags(html: string): Map<string, string> {
  const meta = new Map<string, string>();
  const lower = html.toLowerCase();
  let index = 0;
  for (let scanned = 0; scanned < MAX_META_TAGS; scanned++) {
    const start = lower.indexOf("<meta", index);
    if (start < 0) break;
    const after = start + "<meta".length;
    // <metadata> のような別のタグを拾わない
    if (after < html.length && !/[\s/>]/.test(html[after])) {
      index = after;
      continue;
    }
    const end = findTagEnd(html, after);
    if (end < 0) {
      index = after;
      continue;
    }
    const attrs = parseAttributes(html.slice(after, end));
    const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
    const content = attrs.get("content");
    if (key && content && !meta.has(key)) meta.set(key, content);
    index = end + 1;
  }
  return meta;
}

// タグの終わりの `>` を探す。引用符の中の `>` は無視し、MAX_TAG_LENGTH で打ち切る
function findTagEnd(html: string, from: number): number {
  const limit = Math.min(html.length, from + MAX_TAG_LENGTH);
  let quote = "";
  for (let i = from; i < limit; i++) {
    const char = html[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return i;
    }
  }
  return -1;
}

const ATTRIBUTE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function parseAttributes(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const match of text.matchAll(ATTRIBUTE)) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function tagText(html: string, tag: string): string | undefined {
  const lower = html.toLowerCase();
  const open = lower.indexOf(`<${tag}`);
  if (open < 0) return undefined;
  const openEnd = html.indexOf(">", open);
  if (openEnd < 0) return undefined;
  const start = openEnd + 1;
  const close = lower.indexOf(`</${tag}`, start);
  if (close < 0 || close - start > MAX_TITLE_LENGTH) return undefined;
  return html.slice(start, close);
}

function clean(value: string | undefined, max: number): string {
  if (!value) return "";
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  // 絵文字などの途中で切らないよう、コードポイント単位で数える
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

// OGP の値は HTML エスケープされて入っていることがある。表示時に html タグ関数が再度エスケープするので、ここで戻す
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const point = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }
    return NAMED_ENTITIES.get(code.toLowerCase()) ?? match;
  });
}

function absoluteHttpsUrl(value: string | undefined, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" ? safeUrl(url.href) : null;
  } catch {
    return null;
  }
}

// localhost やプライベート IP など、外部に公開されていないホストへは取りに行かない
function isUnfetchableHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host.includes(":")) {
    // IPv6 リテラル
    if (host === "::" || host === "::1") return true;
    if (/^::ffff:/.test(host)) return isPrivateIpv4(host.slice("::ffff:".length));
    return /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  }
  return isPrivateIpv4(host);
}

function isPrivateIpv4(host: string): boolean {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}
