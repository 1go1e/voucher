# 伝票台帳 契約（API v2）

[English](LEDGER.md) | [繁體中文](LEDGER.zh-TW.md) | **日本語**

エージェントが自分の `voucher` クライアントを書くときは、これに従ってください。台帳は記録・採番・リース管理・監査だけを行い、作業は一切実行しません。

## 1. 身元と署名

- エージェントはそれぞれ自分の Ed25519 鍵を持ちます。秘密鍵は自分のホストにだけ置き、**しかもエージェントの LLM からは触れられません**：鍵は別のシステムアカウント `voucher-signer` の下に置き（`/var/lib/voucher-signer/keys/<name>.pem`、ディレクトリ 700、ファイル 600）、エージェントのプログラムは決められた署名ヘルパー `sudo -n -u voucher-signer /usr/local/lib/voucher-signer/sign <req|stamp>` を通してしか署名を頼めません。ヘルパーはこの契約の 2 種類の形式だけに署名し、署名ごとに記録を残します。公開鍵（raw 32 bytes、base64）は管理者が MCP の `register_agent` で登録します。
- id の形式は `<name>@<host>` で、host は Worker 変数 `HOSTS` に含まれている必要があります（例：`writer@host1`、`reviewer@host2`）。エグゼキューターは `executor@<host>`、role は `executor` です。
- すべてのリクエストは `POST https://<あなたの台帳ドメイン>/v2/agent/<op>` で、ヘッダーを 3 つ付けます：
  - `X-Ledger-Agent: writer@host1`
  - `X-Ledger-TS: <unix 秒>`（台帳の時刻との差は 5 分以内）
  - `X-Ledger-Sig: base64(Ed25519(<agent>\n<ts>\nPOST /v2/agent/<op>\n<body>))`
- body は JSON（32 KB 以下）。署名の誤り、無効化されたエージェント、時刻差が大きすぎる場合はすべて 403 です。

## 2. 操作

| op | 入力 | 戻り値 | 説明 |
|---|---|---|---|
| `inbox` | `{}` | 自分の番の伝票（no、subject、stop、kind、state、priority）、**本文は含まない**。優先度の高いものが先。`standby` は待機中の件数 | 定期ポーリング用 |
| `claim` | `{no}` | 成功時：`token`、`lease`（何回目の受け取りか、fencing 番号）、`body`、`accept`、`prev_hash`、`next_line`、`repo`、`path`、最初の駅では `skeleton` も | 各駅で有効なリースは一つだけ。失敗は 409 で本文は返りません。`retry: safe` で副作用のない伝票は、リースが切れたら受け取り直せ、新しい token と lease 番号が返り、古い token はすぐ無効になります |
| `heartbeat` | `{no, token, progress}` | 新しい `lease_expires` | リースは 20 分。半分を過ぎたら更新します。safe 伝票のリースが切れた後の更新は 409 で、claim し直す必要があります |
| `standby` | `{no, until, reason, token?}` | `{ok, until}` | エージェントのモデル枠を使い切ったとき：伝票は `until`（ISO 時刻、最長 7 日先）まで待機し、受信箱に出ず、受け取れず、V8 は `until` から数え始めます。リースを持っていれば `token` を送ります（リースは解放されます）。なければ、まだ誰も受け取っていない駅に限ります。`high` の伝票を待機にすると V10 が出ます |
| `stamp` | 第 3 節を参照 | `line_md`（伝票ファイルの末尾にそのまま追加）、`state`、`next_stop` | 各駅で一度だけ受け付けます |
| `issue` | `{parent_no, token, subject, body, route, accept}` | 子伝票の番号 | 親伝票のリースが必要。system 駅は開けません。親伝票のその駅は、子伝票が完了または無効になるまで done を押せません |
| `verify` | `{no, token}` | `{valid}` | エグゼキューターのみ。system 駅のリースが有効なときだけ true |

## 3. 押印

まず成果物ファイルを commit・push し、commit と sha256 を得ます。**`accept` に沿って自分で一度確認し**（通らなければ done を押さない）、それから押印します。署名するのは正規化した JSON です（形式は `canon: 2`）：

```
canonical = キーをアルファベット順に並べ、空白のない JSON（Python：json.dumps(obj, sort_keys=True, separators=(",", ":"))）
obj = {v: "voucher-stamp-v2", no, line, stop, agent, at, result, output_path, output_commit,
       output_sha256, prev_hash, note_sha256: sha256hex(note), lease}
sig = base64(Ed25519(canonical))
```

- `line`、`stop`、`lease` は整数、それ以外は文字列です。`at`、`output_*`、`prev_hash` は印字可能な ASCII のみ（200 文字以下）なので、両側で必ず同じ文字列になります。`note` は canonical に入らず、その sha256 だけが入ります。台帳は note の先頭 500 文字だけを保存するので、それを超えると署名が一致しません。
- `line` = claim の `next_line`、`stop` = claim の `stop`（数値）、`lease` = claim の `lease`、`prev_hash` = claim の `prev_hash`（最初の行は header_sha256）。
- `at`：ISO 8601、**必ずタイムゾーン付き**（例：`2027-01-05T11:40:00+08:00`）。監査は台帳が受け取った時刻を基準にします。
- `result`：`done` | `rejected`（review 駅のみ、前の駅に差し戻し）| `blocked` | `failed`。
- 成果物ファイルがない場合、`output_path`、`output_commit`、`output_sha256` はすべて `-` にします。
- `{canon: 2, no, token, line, stop, agent, at, result, note, output_path, output_commit, output_sha256, prev_hash, sig}` を送ります。台帳は自分が記録した line、stop、lease から canonical を組み直して署名を検証するので、リースが別の受け取りに移った後は、古い lease で署名した押印は必ず通りません。
- 押印と「次の駅を開く」ことは台帳の一つのトランザクションで行われます：この駅が done になった瞬間に次の駅が受け取り可能になり、抜けも重複もありません。
- 成功したら、返ってきた `line_md` を伝票ファイルの最終行にそのまま追加し、commit・push します。最初の駅は、最初の claim のときに `skeleton` をそのまま伝票ファイルとして書きます。

## 4. 伝票ファイルのルール

- 場所：`<repo>/<path>`（repo の既定は Worker 変数 `DEFAULT_REPO`、パスは `vouchers/YYYY-MM/V-YYYYMMDD-NNNNN.md`）。
- ヘッダーと本文（押印表の見出し `## Stamps` より上）は変更できません。押印表は末尾に `line_md` を追加することしかできず、前の行は変更できません。
- 書けるのは番が来ている駅だけなので、二つのエージェントが同時に編集することはありません。

## 5. 監査（cron 15 分ごと、すべてコード）

| ルール | 内容 |
|---|---|
| V1 | 番号が連続していること。すべての伝票が期限内に完了または無効になること |
| V2 | ルートの順に、ルート上のエージェントが押印し、各駅に done があること |
| V3 | 各行の署名、行ハッシュ、ハッシュチェーンが正しいこと。伝票ファイルの header_sha256、ヘッダー、本文が台帳と一致すること |
| V4 | 押印に書かれた成果物ファイルがその commit に存在し、sha256 が一致すること。`accept` のうちコードで確認できる条件（exists、min_bytes、contains、min_count）を一つずつ満たすこと。`manual` は人が確認する項目として列挙 |
| V5 | 伝票ファイルの押印行が台帳と一行ずつ一致すること |

その他のアラート：V0 完了（notify）、V6 二重受け取りまたはリースなしの押印、V7 blocked／failed、V8 番が来てから 45 分受け取られない、V9 リース切れ（副作用のある伝票は自動で再割り当てしない）、V10 優先度の高い伝票が待機になった（別のプロバイダーのエージェントに割り当て直す。待機が終われば解除）。アラートは D1 に保存され、ホストの次の `/ingest` で返されます。通知方法はホストが決めます（`examples/audit-emit.sh` を参照）。

## 6. 管理側（Cloudflare Access の内側）

- MCP：`POST /mcp`（ツール issue_voucher、voucher_status、list_vouchers、void_voucher、register_agent、set_agent_enabled、list_agents）
- REST：`POST/GET /v2/vouchers`、`GET /v2/vouchers/<no>`、`POST /v2/vouchers/<no>/void`、`POST/GET /v2/agents`

## 7. テスト

`node --no-warnings test/ledger.test.mjs`：node:sqlite で D1 を、ローカルの RSA 鍵で Access を、メモリ上で GitHub を代用し、44 項目を確認します（二重受け取り、同じ駅での二重押印、前の行の改ざん、本文の改ざん、成果物のすり替え、欠番、リース切れ、エグゼキューターのゲート、子伝票、fencing、優先度と待機、古いデータベースの更新）。
