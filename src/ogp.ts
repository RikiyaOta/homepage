// 投稿に貼られたリンク先の OGP (Open Graph Protocol) を取得してカード表示に使う。
// 外部サイトへの HTTP 要求になるので、待ち時間と取得サイズに上限を設ける。

import { safeUrl } from "./html.ts";

export interface Ogp {
  // リンク先の最終的な URL (リダイレクト後)
  url: string;
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
}

const REQUEST_TIMEOUT_MS = 4000;
// ページ全体を読み込まないように、先頭だけを見る
const MAX_BYTES = 512 * 1024;
// 1 ページあたりの OGP 取得にかける合計時間。これを過ぎたリンクはカードを諦めて URL 表示に落とす
const TOTAL_BUDGET_MS = 5000;
const CONCURRENCY = 5;
const USER_AGENT = "Mozilla/5.0 (compatible; rikiyaota-ogp/1.0; +https://rikiyaota.kyoto/)";

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 220;

// 複数のリンクをまとめて取得する。同じ URL は 1 回だけ取得する。
export async function fetchOgps(urls: string[], budgetMs = TOTAL_BUDGET_MS): Promise<Map<string, Ogp>> {
  const unique = [...new Set(urls)];
  const result = new Map<string, Ogp>();
  const deadline = Date.now() + budgetMs;
  let index = 0;

  const run = async () => {
    while (index < unique.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const url = unique[index++];
      const ogp = await fetchOgp(url, Math.min(REQUEST_TIMEOUT_MS, remaining));
      if (ogp) result.set(url, ogp);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, unique.length) }, run));
  return result;
}

// 1 つの URL から OGP を取得する。取得できなければ null (呼び出し側は URL 表示に落とす)
export async function fetchOgp(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Ogp | null> {
  const target = safeUrl(url);
  if (!target || isUnfetchableHost(new URL(target))) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
    });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type") ?? "";
    if (!/html/i.test(contentType)) return null;
    const html = decode(await readBytes(response, MAX_BYTES), contentType);
    return parseOgp(html, response.url || target);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
    /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function parseOgp(html: string, url: string): Ogp {
  const meta = parseMetaTags(html);
  const pick = (...keys: string[]) => keys.map((key) => meta.get(key)).find((value) => value);
  const title = clean(pick("og:title", "twitter:title") ?? tagText(html, "title"), TITLE_MAX);
  const description = clean(pick("og:description", "twitter:description", "description"), DESCRIPTION_MAX);
  const siteName = clean(pick("og:site_name", "application-name"), TITLE_MAX);
  const image =
    absoluteUrl(pick("og:image", "og:image:url", "twitter:image", "twitter:image:src"), url) ?? undefined;
  return {
    url,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(image ? { image } : {}),
  };
}

// <meta property="og:title" content="..."> を key (og:title) → content の対応にする。
// 同じ key が複数あれば最初のものを採用する
function parseMetaTags(html: string): Map<string, string> {
  const meta = new Map<string, string>();
  for (const match of html.matchAll(/<meta\s+[^>]*>/gi)) {
    const attrs: Record<string, string> = {};
    for (const attr of match[0].matchAll(/([a-zA-Z:_-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[attr[1].toLowerCase()] = attr[3] ?? attr[4] ?? attr[5] ?? "";
    }
    const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
    const content = attrs.content;
    if (key && content && !meta.has(key)) meta.set(key, content);
  }
  return meta;
}

function tagText(html: string, tag: string): string | undefined {
  return new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(html)?.[1];
}

function clean(value: string | undefined, max: number): string {
  if (!value) return "";
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// OGP の値は HTML エスケープされて入っていることがある。表示時に html タグ関数が再度エスケープするので、ここで戻す
function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const point = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }
    return named[code.toLowerCase()] ?? match;
  });
}

function absoluteUrl(value: string | undefined, base: string): string | null {
  if (!value) return null;
  try {
    return safeUrl(new URL(value, base).href);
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
