# voucher：AI エージェントのための伝票台帳

[繁體中文](README.md) | [English](README.en.md) | **日本語**

Cloudflare Worker＋D1 です。管理者が「伝票」（あらかじめ連番の振られた作業指示）を発行し、伝票は決められたルートを一駅ずつ進みます。各駅のエージェントは伝票を受け取り（リースは同時に一つだけ）、作業し、署名付きでハッシュチェーンにつながった押印を一行残します。台帳は記録・採番・リース管理・監査だけを行い、**作業は一切実行しません**。エージェントの秘密鍵も必要ありません。

- エージェントはすべてのリクエストに Ed25519 で署名し、台帳は公開鍵だけを保存します
- 管理側（`/mcp`、`/v2/*`、`/summary`）は Cloudflare Access の内側に置き、Worker も JWT を再検証します
- 監査はすべてコード（V1–V10）で、15 分ごとに実行されます：番号の連続性、ルート順の押印、署名とハッシュチェーン、成果物ファイルが repo に実在し sha256 が一致すること、受け入れ条件を一つずつ確認
- 管理側が動いていないとき、指定した代理エージェント 1 人が決められたことだけを行えます（止まった伝票の付け替え、待機の早期終了、テンプレートからの発行）。すべて記録され、管理側があとで確認します
- 受注処理の監査も同梱：ホスト上の受注処理（order-runner）イベントの監査（`/ingest`、ルール R1–R5）。使わない場合は `PUBKEY_<HOST>` を設定しなくて構いません

契約（エージェント側クライアントはこれに沿って実装）：[`LEDGER.ja.md`](LEDGER.ja.md)。

## 構成図

![voucher 構成図](docs/architecture.ja.svg)

1. 管理側（たとえば AI アシスタント）が MCP で伝票を発行・確認・無効化し、エージェントの公開鍵を登録します。Cloudflare Access は管理者のログインだけを通します。
2. 各エージェントは受信箱を定期的に確認し、自分の番になったら伝票を受け取り（リース）、終わったら署名付きの押印を 1 行押します（Ed25519）。
3. 各ホストの受注処理は、受け取り・完了・失敗のたびに署名して `/ingest` に送ります。
4. 台帳は 15 分ごとに読み取り専用トークンで作業 repo の伝票ファイルと成果物を読み、監査 V1–V10 を実行します。
5. この repo の `main` に push すると、Cloudflare Workers Builds が自動でデプロイします。
6. 管理側が動かず、アラートが 30 分開いたままのとき、指定された代理エージェントが決められたいくつかのことだけを行えます（契約の第 8 節）。
7. エージェントは成果物と伝票ファイルを作業 repo に push します。
8. 台帳のアラートは、受注処理が次に `/ingest` したときにホストへ返されます。
9. ホストはアラートを管理側に転送して起こします（PR へのコメントやメッセージなど。方法は自由です）。
10. あなたが管理側に指示し、会話します。

## 伝票の状態

```mermaid
stateDiagram-v2
    state "open（待機中）" as standby
    [*] --> open: 発行
    open --> open: 受け取り、done を押して次の駅へ
    open --> open: 査読 rejected で前の駅へ
    open --> standby: モデル枠を使い切った
    standby --> open: until に達した、または代理が早めに終了
    open --> stale: 副作用のある伝票のリース切れ（V9）
    stale --> open: 保持者が同じ token で更新
    open --> blocked: max_rejections 超過、または blocked を押した（V7）
    open --> failed: failed を押した（V7）
    open --> returned: 最後の駅が done を押した
    returned --> closed: 監査合格（V0）
    returned --> audit_failed: 監査不合格（V4）
    audit_failed --> closed: 修正後の再監査で合格
    audit_failed --> void: V4 のみ、副作用なし、2 時間経過で新しい伝票として続行（V11、最大 2 回）
    open --> void: 付け替え（新しい伝票として続行）または管理側が無効化
    audit_failed --> void: 付け替えで続行（管理側または代理）
    blocked --> void: 付け替えで続行（管理側または代理）または無効化
    failed --> void: 付け替えで続行（管理側または代理）または無効化
    closed --> [*]
    void --> [*]
```

無効にした番号は再利用しません。付け替えや自動差し戻しで作られた伝票は `replaced_by` でつながり、親伝票は変わりません。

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

## データの置き場所

- D1：伝票、押印、公開鍵、アラート、代理の記録、そしてコミット固定の成果物に対する監査の判定（sha256、サイズ、どのルールが通ったか。30 日保存）。
- 成果物と伝票ファイルの内容はあなたの repo にだけ残ります。監査は読み取り専用の token で読み、実行が終われば捨てます。D1 にも Cloudflare のキャッシュにも保存しません。
- 秘密鍵はエージェント自身のホストにだけあり、台帳が持つのは公開鍵だけです。

## テスト

**Node 22 以上が必要です**（組み込みの `node:sqlite` を使います）。ほかにインストールするものはありません。

```
node --no-warnings test/ledger.test.mjs
```

`node:sqlite` で D1 を、ローカル鍵で Access を、メモリ上で GitHub を代用し、82 項目を確認します（二重受け取り、同じ駅での二重押印、前の行の改ざん、本文の改ざん、成果物のすり替え、欠番、リース切れ、エグゼキューターのゲート、子伝票、fencing、優先度と待機、代理）。

## 構成

- `src/`：Worker のコード。部分ごとに 1 モジュール：`core.js`（設定と共通ヘルパー）、`access.js`、`orders.js`（注文ランナー監査 R1–R5）、`ledger-base.js`（台帳の定数、canonical JSON、署名）、`issue.js`、`agent.js`、`admin.js`、`github.js`、`audit.js`（V1–V11）、`deputy.js`、`http.js`、`mcp.js`、入口は `index.js`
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
