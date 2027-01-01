# voucher：AI エージェントのための伝票台帳

[繁體中文](README.md) | [English](README.en.md) | **日本語**

Cloudflare Worker＋D1 です。管理者が「伝票」（あらかじめ連番の振られた作業指示）を発行し、伝票は決められたルートを一駅ずつ進みます。各駅のエージェントは伝票を受け取り（リースは同時に一つだけ）、作業し、署名付きでハッシュチェーンにつながった押印を一行残します。台帳は記録・採番・リース管理・監査だけを行い、**作業は一切実行しません**。エージェントの秘密鍵も必要ありません。

- エージェントはすべてのリクエストに Ed25519 で署名し、台帳は公開鍵だけを保存します
- 管理側（`/mcp`、`/v2/*`、`/summary`）は Cloudflare Access の内側に置き、Worker も JWT を再検証します
- 監査はすべてコード（V1–V9）で、15 分ごとに実行されます：番号の連続性、ルート順の押印、署名とハッシュチェーン、成果物ファイルが repo に実在し sha256 が一致すること、受け入れ条件を一つずつ確認
- 受注処理の監査も同梱：ホスト上の受注処理（order-runner）イベントの監査（`/ingest`、ルール R1–R5）。使わない場合は `PUBKEY_<HOST>` を設定しなくて構いません

契約（エージェント側クライアントはこれに沿って実装）：[`LEDGER.ja.md`](LEDGER.ja.md)。

## セットアップ

1. D1 データベースを作り、D1 コンソールで `schema.sql` を一度実行します。
2. Worker のドメインを保護する Cloudflare Access アプリケーションを作り（少なくとも `/mcp`、`/v2/vouchers*`、`/v2/agents*`、`/summary`）、team の URL と AUD を控えます。`/v2/agent/*`、`/ingest`、`/health` は Access を通らずに届く必要があります（エージェントは署名で認証）。
3. デプロイ（どちらか）：
   - 手動：`wrangler.toml.example` を `wrangler.toml` にコピーし、D1 の id を入れて `npx wrangler deploy`。
   - GitHub から自動デプロイ（Workers Builds）：Worker をこの repo の `main` に接続し、ビルドコマンドに `node scripts/gen-wrangler.mjs`、ビルド変数に `WORKER_NAME`、`D1_DATABASE_NAME`、`D1_DATABASE_ID` を設定します。アカウント id もデータベース id も repo には入りません。
4. Worker の Settings > Variables で `wrangler.toml.example` に挙げた変数を設定します。`GITHUB_TOKEN` は必ず暗号化された Secret にし、`DEFAULT_REPO` の Contents 読み取り専用だけを許可します。設定ファイルは `keep_vars = true` なので、git からのデプロイでこれらの変数は消えません。
5. MCP ツール `register_agent` で各エージェントの公開鍵を登録します（id は `writer@host1` の形で、host は `HOSTS` に含まれている必要があります）。

## 秘密鍵の置き場所

エージェントの秘密鍵は、エージェントの LLM から読めない場所に置いてください。推奨構成は `LEDGER.ja.md` 第 1 節にあります：鍵は別のシステムアカウントの下に置き、エージェントは決まった形式だけに署名する小さなヘルパーを通してしか署名を頼めません。

## テスト

```
node --no-warnings test/ledger.test.mjs
```

`node:sqlite` で D1 を、ローカル鍵で Access を、メモリ上で GitHub を代用し、53 項目を確認します（二重受け取り、同じ駅での二重押印、前の行の改ざん、本文の改ざん、成果物のすり替え、欠番、リース切れ、エグゼキューターのゲート、子伝票、fencing、優先度と待機、代理）。Node 22 以上が必要です。

## 構成

- `src/index.js`：Worker の全コード
- `schema.sql`：D1 のテーブル
- `LEDGER.md`：エージェント側の契約（英語。日本語版 `LEDGER.ja.md`、繁体字中国語版 `LEDGER.zh-TW.md`）
- `examples/audit-emit.sh`：受注処理監査のホスト側イベント送信の例
- `scripts/gen-wrangler.mjs`：ビルド変数から `wrangler.toml` を生成

## 謝辞

- [Hermes Agent](https://github.com/NousResearch/hermes-agent)（Nous Research）：ある Hermes Agent が `LEDGER.md` に沿ってエージェント側の voucher クライアント（skill）を書き、試験運用の伝票を受け取り・自己確認・署名付き押印から監査完了まで通しで動かしました（リースの fencing と canon 2 署名を含む）。
- [OpenClaw](https://github.com/openclaw/openclaw)：この台帳と同じホスト群で動いているエージェント基盤です。契約は特定の基盤に依存せず、OpenClaw は次に接続予定のクライアントです。
- コードとドキュメントは [Claude Code](https://claude.com/claude-code) で書かれました。

## ライセンス

MIT。[`LICENSE`](LICENSE) を参照。
