# AGENTS.md — AI エージェント開発・運用ガイドライン

このドキュメントは、本リポジトリで作業を行うすべての AI コーディングエージェント（Antigravity, Claude, Copilot 等）が遵守すべき設計思想、アーキテクチャ規約、ツール制約、および過去の教訓をまとめたものです。

---

## 1. 最重要グローバル制約（Must-Follow Rules）

1. **言語・仕様記述**:
   - 仕様書、実装計画、ドキュメント、コミットメッセージ、チャット応答はすべて **日本語** で記述すること。
2. **ツール管理 (`mise`)**:
   - 開発ツール（Node.js, pnpm, pinact）はすべて [`mise.toml`](mise.toml) / [`mise.lock`](mise.lock) で管理すること。
   - コマンド実行時は常に `mise exec -- <command>` を介すること。
3. **サプライチェーンセキュリティ（3日間ルール & Hash Pinning）**:
   - `mise.toml` の `minimum_release_age = "3d"`、`pnpm-workspace.yaml` の `minimumReleaseAge: 4320`、`renovate.json` の `minimumReleaseAge: "3 days"`（3日間）を厳格に順守すること（リリース後3日未満の新着パッケージ・ツールはインストールしない）。これらの設定値は変更しないこと。
   - `mise.toml` のツールと `package.json` の依存は `x.y.z` で完全固定すること。Renovate は `renovate.json` の `"enabled": false` で停止しており、更新はオーナーが気づいたときに手動で行う。
   - GitHub Actions ワークフロー内のすべてのアクションは **40文字の Git コミットハッシュ（+バージョンコメント `# vX.Y.Z`）** で完全固定すること（`mise exec -- pinact run` を使用）。
4. **プライバシー・ドキュメント制約**:
   - ユーザーの要望により、`README.md` 等の対外的なドキュメントにはカスタムドメイン名を明記・過剰アピールしないこと。

---

## 2. アーキテクチャ

### 2.1 構成

- **Cloudflare Worker 1 本だけ**で動く。フレームワークや DB は持たない。バインディングは、トップページの作り置きを置く Workers KV (`SNAPSHOT`) だけ。
- 画像などの固定ファイルは `assets/` に置き、Workers Static Assets で配信する（R2 は使わない）。`assets/public/foo.jpg` は `/public/foo.jpg` で返る。パスに一致するファイルがあれば Worker を通らないので、ヘッダーは [`assets/_headers`](assets/_headers) で付ける。
- コンテンツはすべて Nostr から取得する。
  - トップ (`/`) の 1 ページだけ。プロフィール画像 (kind 0 の picture)・名前・自己紹介 (kind 0 の about)・リンクの下に、自分の短文投稿 (kind 1) のうちリプライ以外を 20 件ずつ並べる。`?until=` で前の投稿へ、前の投稿のページからは「最新の投稿へ」でトップへ戻る
  - NIP-05 (`/.well-known/nostr.json`)
- `www.` 付きのホストへのアクセスは、`www.` なしのホストへ 301 リダイレクトする（`wrangler.jsonc` で www 付きのドメインも Worker に割り当てている）。
- 依存パッケージは `nostr-tools`（署名検証・NIP-19/10/27 の解析）のみ。開発用に `wrangler` と `typescript`。

### 2.2 ファイル

| ファイル                         | 役割                                                             |
| :------------------------------- | :--------------------------------------------------------------- |
| [`src/config.ts`](src/config.ts) | サイト名・ホスト名・npub・リンク・取得先リレー                             |
| [`src/index.ts`](src/index.ts)   | ルーティング、定期実行の入口、キャッシュ、レスポンスヘッダー     |
| [`src/nostr.ts`](src/nostr.ts)   | リレーへの問い合わせ（WebSocket 直接）とプロフィール・投稿の取得 |
| [`src/pages.ts`](src/pages.ts)   | HTML テンプレートと CSS                                          |
| [`src/ogp.ts`](src/ogp.ts)       | リンク先の OGP の取得とパース                                    |
| [`src/snapshot.ts`](src/snapshot.ts) | トップページの材料の作り置き（定期実行で KV に保存・読み出し） |
| [`src/html.ts`](src/html.ts)     | 自動エスケープ付きの `html` タグ関数                             |
| [`tests/`](tests)                | Node 標準テストランナーのテストと疑似リレー                      |

### 2.3 デザイン（1 枚ものの簡素なページ）

- タブやページ分割はせず、1 ページにまとめる。区切り線は使わず余白で区切る。
- 生成り寄りの白背景と黒文字に、リンクだけテラコッタ色 (`--accent`) を使う。
- 投稿の日付は本文の頭に小さく添える（今年は「9月30日」、それ以前は「2025年12月31日」）。日付は primal.net の投稿ページ (`/e/<nevent>`) へのリンク。トップのプロフィールリンクは nosta.me。
- 参考にしたサイトの見た目（タブ、大きな太字のサイト名、点線の罫線、右寄せの日付）に寄せないこと。
- 本文の URL は `https://` と `www.` を外し、40 文字を超えたら「…」で省いて表示する。YouTube の動画 URL は URL の代わりに `youtube-nocookie.com` のプレーヤーを iframe で埋め込む（CSP の `frame-src` で許可）。
- リンクを貼った投稿は、単独の行にあるリンク先の OGP（タイトル・説明・サイト名・画像）をカードにして表示する。文の途中のリンクや、取得できなかったリンクは URL 表示のままにする。画像 URL や YouTube（埋め込み済み）はカードにしない。
- Web フォントは読み込まず OS のフォントを使う。CSS は `src/pages.ts` 内に直接書く。
- クライアント JavaScript は使わない（CSP でも禁止している）。
- ダークモードは `prefers-color-scheme` で対応する。
- 短文投稿の見出しは「Posts」と呼ぶ（「Notes」という語は使わない）。
- 検索エンジンに載せない（`<meta name="robots" content="noindex">` と `X-Robots-Tag: noindex`）。`robots.txt` でクロールを禁止すると noindex が読まれなくなるので使わない。

---

## 3. 実装上の注意

### ① HTML は必ず `html` タグ関数で組み立てる

- 投稿本文やプロフィールは外部データなので、文字列連結で HTML に埋め込まないこと。`html` タグ関数は埋め込んだ値を自動でエスケープする。
- `raw()` はエスケープしない。固定の CSS など信頼できる文字列にだけ使うこと。
- URL を `href` / `src` に使うときは `safeUrl()` で http(s) 以外を捨てること。

### ② リレーへの問い合わせ

- `nostr-tools` の `SimplePool` は使わない。接続失敗や EOSE タイムアウトでも `oneose` が呼ばれ、「リレーが本当に応答したか」を区別できないため。`src/nostr.ts` で WebSocket を直接扱っている。
- 受け取ったイベントは `matchFilter` と `verifyEvent` を通したものだけ採用する。
- リレーごとに持っている投稿が違うので、すべてのリレーの応答 (EOSE) を待ってマージする。先に応答したリレーだけで打ち切らないこと。応答しないリレーは 3 秒のタイムアウトで打ち切る。
- Workers ではリクエストをまたいで WebSocket を使い回せないので、問い合わせごとに接続して閉じる。

### ③ キャッシュ

- トップページは、5 分ごとの定期実行 (`scheduled`) が KV に置いた材料から表示する（[`src/snapshot.ts`](src/snapshot.ts)）。アクセス時にリレーや外部サイトを待たせないため。新しい投稿の反映はおおむね 5〜7 分。
  - 置くのは HTML ではなく材料。形を変えたら `VERSION` を上げること。
  - 15 分以上古ければ定期実行が止まっているとみなし、リレーから直接取得する。それも失敗したら古い作り置きで代用する。
  - リレーから取得できなかった定期実行は、作り置きを上書きせずエラーにする。
  - 署名の検証は 1 件あたり 2 ミリ秒ほど CPU を使うので、検証済みの ID は作り置きに残し、次回はハッシュの照合だけにする。
  - 作り置きから表示したときだけ、応答に `X-Snapshot-At`（作成日時）を付ける。15 分以上古い作り置きで代用したときは付けない。
  - `wrangler.jsonc` に KV の id は書かない。最初のデプロイで Wrangler が作り、以降は同じものを使う。
  - KV の無料枠は 1 日 1,000 回の書き込みまで。定期実行の間隔を縮めるときは注意すること。
- 以下は、前の投稿のページと、作り置きが使えないときのトップページの話。
- Cache API (`caches.default`) を使う。5 分以内はキャッシュを返し、過ぎたらリレーから取得し直して新しいページを返す。
- stale-while-revalidate（古いページを返しつつ裏で作り直す）にはしないこと。アクセスの少ないサイトでは、ほぼ毎回の初回表示が古い内容になってしまう。（作り置きはアクセスと関係なく更新されるので、この問題は起きない）
- 作り直しでリレーから取得できなかったとき（自己紹介か投稿が取れなかったとき）は、古いキャッシュがあればそれを返す (stale-if-error)。古いキャッシュは最長 24 時間保持する。
- リレーから 1 つも応答がなく、古いキャッシュもないときは 503 を返し、キャッシュしない。
- Cache API はカスタムドメインでのみ有効。Node のテストでは `caches` がないので毎回作る。

### ④ テスト

- 本物のリレーには接続しない。[`tests/mock-relay.ts`](tests/mock-relay.ts) を起動し、`Env` の `NOSTR_RELAYS` / `NOSTR_NPUB` で接続先を差し替えて Worker の `fetch` / `scheduled` を直接呼ぶ。KV はメモリ上の偽物を渡す（[`tests/snapshot.test.ts`](tests/snapshot.test.ts)）。
- テストファイルは TypeScript のまま Node で実行する（型の除去のみ）。`enum` などの型以外の構文は使わないこと（`tsconfig.json` の `erasableSyntaxOnly`）。

### ⑤ pnpm

- pnpm 11 以降では `package.json` の `pnpm` フィールドは無視される。設定は [`pnpm-workspace.yaml`](pnpm-workspace.yaml) に書くこと。
- `pnpm deploy` は pnpm の組み込みコマンドなので、デプロイスクリプトは `pnpm run deploy` で呼ぶこと。

### ⑥ GitHub Actions

- ランナーは Node.js 24 で動作するため、`actions/checkout@v7` や `jdx/mise-action@v4` 等の Node 24 対応アクションを使用し、`pinact` でピン留めすること。

### ⑦ デプロイの鍵とリポジトリ設定（`RikiyaOta/platform` で管理）

- このリポジトリの設定（説明、ブランチ保護、必須の CI、Environment）と、デプロイ用の Cloudflare トークンは、別リポジトリの [`RikiyaOta/platform`](https://github.com/RikiyaOta/platform) が Terraform で管理している。GitHub や Cloudflare の画面で直接変えないこと。
- 定義は platform の [`projects.yaml`](https://github.com/RikiyaOta/platform/blob/main/projects.yaml) の `homepage`。次のものが、main からしか使えない Environment `production` に書き込まれ、`deploy.yml` が使う。
  - Secret `DEPLOY_CLOUDFLARE_API_TOKEN`: `wrangler deploy` 用のトークン
  - Variable `CLOUDFLARE_ACCOUNT_ID`: アカウント ID
  - Secret `TFSTATE_R2_*`: Terraform 用の鍵。このリポジトリは Terraform を使わないので未使用
- **Wrangler で新しい種類のリソース（D1、R2 など）やドメインを使うときは、先に platform でトークンの権限を足す。** 足りないとデプロイが `Authentication error` で失敗する。
- `ci.yml` のジョブ名 (`name`) を変えるときは、platform の `required_status_checks` も合わせること。ずれるとマージできなくなる。
- platform で作業するときは、platform の `AGENTS.md` に従うこと（マージの条件などが決まっている）。

### ⑧ OGP カード

- 依存パッケージは増やさない。メタタグの抽出は `src/ogp.ts` の自前の走査で行う。`</head>` まで・タグ長・タグ数の上限を設け、閉じないタグが並んでいても走査量が入力サイズに比例するようにする（正規表現の後戻りで CPU を使い切らないため）。
- 外部への HTTP 要求は待ち時間 (`REQUEST_TIMEOUT_MS`)・取得サイズ (`MAX_BYTES`)・取得回数 (`MAX_REQUESTS`、リダイレクトを含む)・1 ページの合計時間 (`TOTAL_BUDGET_MS`。定期実行では `OGP_BUDGET_MS`) に上限を設ける。リダイレクトは自分で追い、飛び先のホストも検査する。
- 単独の行にあるリンクだけをカードの対象にし、文の途中のリンクは URL のまま表示する。`localhost` やプライベート IP（IPv6 を含む）、サイト自身のホスト（アクセス時はリクエストのホスト、定期実行では `config.host`）には取りに行かない。
- タイトルが取れないページはカードにしない。`og:image` は https だけ使う（CSP が `img-src https:`）。OGP の値は HTML エスケープされていることがあるので、いったん戻してから `html` タグ関数で出力する。
- 取得結果は URL ごとに、成功は 1 日、失敗は 1 時間キャッシュする。置き場所は、定期実行では作り置きの中、アクセス時は Cache API。Cache API では保持時間を応答の `Cache-Control` で指定する（付けないと既定の約 120 分になる）。ページ全体の時間切れ・回数切れで諦めた分は、リンク先の失敗と混ぜずキャッシュしない。
- テストでは本物のサイトへ接続しない。`tests/ogp.test.ts`・`tests/site.test.ts`・`tests/snapshot.test.ts` で `globalThis.fetch` を差し替える（疑似リレーと同じ考え方）。

---

## 4. 検証ワークフロー

コードを変更した際は、必ず以下を実行してから作業を完了すること:

```bash
mise exec -- pinact run --verify   # GitHub Actions のピン留め検証
mise exec -- pnpm typecheck        # 型チェック
mise exec -- pnpm test             # テスト（疑似リレーを使用）
mise exec -- pnpm check            # Worker のバンドル確認 (wrangler deploy --dry-run)
```

見た目を確認するときは `mise exec -- pnpm dev` で起動する。取得先を疑似リレーに向けるには `--var NOSTR_RELAYS:<url> --var NOSTR_NPUB:<npub>` を付ける。定期実行は `--test-scheduled` を付けて起動し、`/__scheduled?cron=*/5+*+*+*+*` を開くと動く。

---

## 5. リポジトリ構成

```
.
├── .github/
│   └── workflows/
│       ├── ci.yml           # PR 検証
│       └── deploy.yml       # main マージ時に wrangler deploy (鍵は platform が発行)
├── src/                     # Worker 本体
├── tests/                   # テストと疑似リレー
├── assets/                  # 固定ファイル (Workers Static Assets で配信)
├── renovate.json            # 依存の自動更新 (現在は停止中)
├── wrangler.jsonc           # Worker 設定 (カスタムドメイン・KV・定期実行)
├── tsconfig.json
├── pnpm-workspace.yaml
├── mise.toml                # ツール定義
├── mise.lock                # 全プラットフォーム向けツールバージョン固定
├── package.json
└── README.md
```
