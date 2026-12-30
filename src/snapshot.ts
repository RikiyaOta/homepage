// トップページの材料 (プロフィール・投稿・OGP) の作り置き。
// 定期実行 (Cron Triggers) で集めて KV に置き、アクセス時はそれを読むだけにする。
// HTML ではなく材料を置くので、デザインの変更はデプロイ直後から反映される。

import { getPosts, getProfile, type PostsPage, type Profile, type VerifiedIds } from "./nostr.ts";
import { fetchOgps, recordStore, type Ogp, type OgpRecord } from "./ogp.ts";
import { postLinks } from "./pages.ts";

// KV のうち、ここで使う操作だけの型
export interface SnapshotStorage {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
}

export interface Snapshot {
  version: number;
  pubkey: string;
  savedAt: number;
  profile: Profile | null;
  page: PostsPage;
  // 取得できなかったリンクも、しばらく取りに行かないように null で残す
  ogps: OgpRecord;
  // 署名を検証済みのイベントの ID。次回の定期実行で検証を省くために使う
  verifiedIds: string[];
}

const KEY = "home";
// Snapshot の形を変えたら上げる。古い形の作り置きは無視される
const VERSION = 1;
// 定期実行は 5 分ごと。これより古ければ定期実行が止まっているとみなし、リレーから直接取得する
const MAX_AGE_MS = 15 * 60 * 1000;
// 表示を待たせないので、アクセス時 (5 秒) より長く待てる
const OGP_BUDGET_MS = 20_000;

export async function readSnapshot(storage: SnapshotStorage | undefined, pubkey: string): Promise<Snapshot | null> {
  if (!storage) return null;
  try {
    const snapshot = (await storage.get(KEY, "json")) as Snapshot | null;
    return snapshot?.version === VERSION && snapshot.pubkey === pubkey ? snapshot : null;
  } catch {
    // KV が読めなくても、リレーから直接取得すれば表示できる
    return null;
  }
}

export function isFresh(snapshot: Snapshot): boolean {
  return Date.now() - snapshot.savedAt < MAX_AGE_MS;
}

export function snapshotOgps(snapshot: Snapshot): Map<string, Ogp> {
  return new Map(Object.entries(snapshot.ogps).flatMap(([url, { ogp }]) => (ogp ? [[url, ogp] as const] : [])));
}

// 材料を集めて KV に置く。リレーから取得できなければ、前回の作り置きを残したままエラーにする
export async function refreshSnapshot(
  storage: SnapshotStorage,
  options: { relays: string[]; pubkey: string; excludeHost: string },
): Promise<void> {
  const { relays, pubkey, excludeHost } = options;
  const previous = await readSnapshot(storage, pubkey);
  const verified: VerifiedIds = { known: new Set(previous?.verifiedIds), seen: new Set() };

  const [profile, posts] = await Promise.all([
    getProfile(relays, pubkey, verified),
    getPosts(relays, pubkey, undefined, verified),
  ]);
  if (!profile.ok || !posts.ok) throw new Error("リレーから取得できなかったので、作り置きを更新しませんでした");

  const ogps: OgpRecord = {};
  await fetchOgps(posts.data.posts.flatMap(postLinks), {
    excludeHost,
    budgetMs: OGP_BUDGET_MS,
    store: recordStore(previous?.ogps ?? {}, ogps),
  });

  const snapshot: Snapshot = {
    version: VERSION,
    pubkey,
    savedAt: Date.now(),
    profile: profile.data,
    page: posts.data,
    ogps,
    verifiedIds: [...verified.seen],
  };
  await storage.put(KEY, JSON.stringify(snapshot));
}
