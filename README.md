# RikiyaOta

文字だけの簡素な個人ページです。自己紹介と投稿は [Nostr](https://nostr.com/) から取得して表示します。

| パス | 内容 |
| :--- | :--- |
| `/` | Nostr プロフィール (kind 0) の画像、名前、自己紹介文、リンク。その下に自分の Nostr 投稿 (kind 1) をリプライを除いて 20 件ずつ表示 (`?until=` で前の投稿へ)。単独の行にリンクを貼った投稿はリンク先の OGP をカードで表示 |
| `/.well-known/nostr.json` | NIP-05。サイトのドメインを Nostr の認証済み ID として使うためのもの |
| `/public/*` | [`assets/public/`](assets/public) に置いたファイルをそのまま返す (Workers Static Assets) |

管理画面やデータベースはありません。Nostr アプリから投稿すれば、数分でサイトに反映されます。

## 仕組み

- Cloudflare Workers 上の 1 本の Worker が、Nostr リレーへ WebSocket で問い合わせて HTML を作ります。フレームワークは使っていません。
- トップページの材料 (プロフィール・投稿・OGP) は 5 分ごとの定期実行で集めて Workers KV に置き、アクセス時はそれを読むだけで表示します。定期実行が 15 分以上止まっているときは、アクセス時にリレーから直接取得します。それも失敗したら、古い作り置きを表示します。
- 新しい投稿がトップページに出るまでは、おおむね 5〜7 分です (定期実行の間隔 5 分と、KV・ブラウザのキャッシュ各 1 分ほど)。
- 届いたイベントは署名を検証し、自分の公開鍵のものだけを表示します。
- 設定したすべてのリレーに同時に問い合わせ、応答をマージして表示します。応答しないリレーは 3 秒で打ち切ります。
- 前の投稿のページ (`?until=`) はアクセス時に作ります。作った HTML は Cloudflare のキャッシュに保存し、5 分以内のアクセスにはそれを返します。5 分を過ぎるとリレーから取得し直して新しいページを返します。リレーから取得できなかったときは古いページで代用します。
- 投稿中の単独の行にあるリンクは、リンク先の OGP (タイトル・説明・画像) を取得してカードとして表示します。取得できなかったリンクは URL のまま表示します。OGP は URL ごとに 1 日ほどキャッシュします。
- 検索エンジンには載せません (`noindex`)。

## 設定

サイト名、npub、リンク、取得先のリレーは [`src/config.ts`](src/config.ts) にまとまっています。取得先のリレーは、普段使っている Nostr アプリの書き込み先リレーと揃えてください。

## 開発

ツールは [`mise`](https://mise.jdx.dev/) で管理しています。

```bash
mise install
mise exec -- pnpm install

# ローカルで起動 (http://localhost:8787)
mise exec -- pnpm dev

# 定期実行を試すときは --test-scheduled を付けて起動し、別の端末から呼ぶ
mise exec -- pnpm dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"

# 型チェック・テスト・バンドル確認
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm check
```

テストは Node 標準のテストランナーで動き、本物のリレーには接続しません。テスト用の鍵で署名したイベントを返す疑似リレー ([`tests/mock-relay.ts`](tests/mock-relay.ts)) を使います。

## デプロイ

`main` にマージすると GitHub Actions が `wrangler deploy` を実行します。カスタムドメインは [`wrangler.jsonc`](wrangler.jsonc) の `routes` で設定しています。

GitHub Secrets に次の 2 つが必要です。

| Secret | 内容 |
| :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | Workers のデプロイ、カスタムドメイン設定、Workers KV の編集ができる API トークン |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID |

Workers KV は手作業で用意する必要はありません。最初のデプロイで Wrangler が自動で作り、以降は同じものを使います。

### 定期実行の確認

- Cloudflare の管理画面で、この Worker の Cron の実行履歴を見ると、5 分ごとの成否が分かります。リレーから取得できなかった回はエラーになります。
- トップページの応答ヘッダー `X-Snapshot-At` は、表示に使った作り置きの作成日時です。このヘッダーがないときは、作り置きを使わず、リレーから取得したページかそのキャッシュ、または古い作り置きを表示しています。
