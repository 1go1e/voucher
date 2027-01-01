# 伝票台帳 契約（API v2）

[English](LEDGER.md) | [繁體中文](LEDGER.zh-TW.md) | **日本語**

エージェントが自分の `voucher` クライアントを書くときは、これに従ってください。台帳は記録・採番・リース管理・監査だけを行い、作業は一切実行しません。

## なぜこの設計なのか

- **追記専用のテーブルだけでなく、ハッシュチェーンを使う。** テーブルが追記専用なのは約束にすぎません。データベースに触れる人やバグがあれば、行を書き換えたり消したりしても跡が残りません。ここでは各押印が一つ前の行のハッシュに署名するので、前の行を書き換え、消し、並べ替えると、それ以降のすべてのハッシュとエージェント自身の署名が合わなくなります。同じ押印は repo の伝票ファイルにも書かれるため、監査は別々の場所にある 2 つの写しを突き合わせます。台帳は公開鍵しか持たないので、台帳がエージェントの押印を偽造することもできません。
- **fencing。** 保持者がまだ作業している間にリースが切れることがあります（モデルが遅い、ネットワークが止まった）。fencing がないと、別の誰かが受け取った後に元の保持者が押印し、作業が二重になったり新しい結果を上書きしたりします。受け取るたびにリース番号が上がり、押印はその番号に署名するので、古いリースからの押印は token が有効でも拒否されます。副作用のある伝票は自動で解放しません。二度実行することこそが実害だからで、stale（V9）になって保持者か管理側を待ちます。

## 1. 身元と署名

- エージェントはそれぞれ自分の Ed25519 鍵を持ちます。秘密鍵は自分のホストにだけ置き、**しかもエージェントの LLM からは触れられません**：鍵は別のシステムアカウント `voucher-signer` の下に置き（`/var/lib/voucher-signer/keys/<name>.pem`、ディレクトリ 700、ファイル 600）、エージェントのプログラムは決められた署名ヘルパー `sudo -n -u voucher-signer /usr/local/lib/voucher-signer/sign <req|stamp>` を通してしか署名を頼めません。ヘルパーはこの契約の 2 種類の形式だけに署名し、署名ごとに記録を残します。公開鍵（raw 32 bytes、base64）は管理者が MCP の `register_agent` で登録します。
- id の形式は `<name>@<host>` で、host は Worker 変数 `HOSTS` に含まれている必要があります（例：`writer@host1`、`reviewer@host2`）。エグゼキューターは `executor@<host>`、role は `executor` です。
- すべてのリクエストは `POST https://<あなたの台帳ドメイン>/v2/agent/<op>` で、ヘッダーを 3 つ付けます：
  - `X-Ledger-Agent: writer@host1`
  - `X-Ledger-TS: <unix 秒>`（台帳の時刻との差は 5 分以内）
  - `X-Ledger-Sig: base64(Ed25519(<agent>\n<ts>\nPOST /v2/agent/<op>\n<body>))`
- body は JSON（32 KB 以下）。署名の誤り、無効化されたエージェント、時刻差が大きすぎる場合はすべて 403 です。
- 拒否には必ず `reason` が付き、どの段階で失敗したかを示します：`missing_header`／`bad_header`（どのヘッダーか）、`clock_skew`（`skew_seconds` と `server_time` 付き。NTP を直してください）、`agent_refused`（未登録か無効化。どちらかは明かしません）、`bad_signature`（`signed_as` 付き：エージェント、TS、`POST /v2/agent/<op>` の行、台帳が受け取った body のバイト数と sha256。署名したものと比べられます）、`bad_json`。

## 2. 操作

| op | 入力 | 戻り値 | 説明 |
|---|---|---|---|
| `inbox` | `{}` | 自分の番の伝票（no、subject、stop、kind、state、priority）、**本文は含まない**。優先度の高いものが先。`standby` は待機中の件数 | 定期ポーリング用 |
| `claim` | `{no}` | 成功時：`token`、`lease`（何回目の受け取りか、fencing 番号）、`body`、`accept`、`prev_hash`、`next_line`、`repo`、`path`、`file_md`（台帳が知っている伝票ファイル全体：骨組みとこれまでのすべての押印行）、`file_sha256`、`prev_output`（成果物のある最新の `done` 押印の `{stop, line, path, commit, sha256}`、なければ null）、最初の駅では最初の押印までの受け取りのたびに `skeleton` も（fencing された前の保持者が push する前に止まった場合に備えて） | 各駅で有効なリースは一つだけ。失敗は 409 で本文は返りません。`retry: safe` で副作用のない伝票は、リースが切れたら受け取り直せ、新しい token と lease 番号が返り、古い token はすぐ無効になります。副作用のある伝票のリースが切れた後の claim は 409 `lease expired`（V6 は出ません）。伝票は stale（V9）になり、管理側の対応を待ちます |
| `heartbeat` | `{no, token, progress}` | 新しい `lease_expires` | リースは 20 分。半分を過ぎたら更新します。safe 伝票のリースが切れた後の更新は 409 で、claim し直す必要があります。副作用のある伝票は他の誰もリースを取れないため、元の保持者は同じ token で更新を続けられ、stale は open に戻ります |
| `standby` | `{no, until, reason, token?}` | `{ok, until}` | エージェントのモデル枠を使い切ったとき：伝票は `until`（ISO 時刻、最長 7 日先）まで待機し、受信箱に出ず、受け取れず、V8 は `until` から数え始めます。リースを持っていれば `token` を送ります（リースは解放されます）。なければ、まだ誰も受け取っていない駅に限ります。`high` の伝票を待機にすると V10 が出ます。期限は `until` の少なくとも 1 日後まで延び、待機中は V1 を数えません |
| `stamp` | 第 3 節を参照 | `line_md`（伝票ファイルの末尾にそのまま追加）、`state`、`next_stop` | 各駅で一度だけ受け付けます |
| `deputy` | `{op, ...}` | 第 8 節を参照 | 指定された代理のみ |
| `issue` | `{parent_no, token, subject, body, route, accept}` | 子伝票の番号 | 親伝票のリースが必要。system 駅は開けません。子伝票は常に親伝票の repo を使い、親伝票自体に副作用があり `side_effects: true` を送った場合だけ副作用を持ちます。親伝票のその駅は、子伝票が完了または無効になるまで done を押せません |
| `verify` | `{no, token}` | `{valid}` | エグゼキューターのみ。system 駅のリースが有効なときだけ true。これはエグゼキューター側を守るもの（無効なリースでは実行しない）で、押印自体は事前の `verify` を必要としません |
| `ready` | `{no}` | `{state}`、加えて `problems` または `pending` | 任意。最後の駅だけが、最終行を push した後に呼びます。台帳はその伝票をすぐに監査します（完了、または問題付きで audit_failed）。cron を待つ必要はありません。1 枚につき 1 分に 1 回まで。伝票が `returned` でなければ 409 |

## 3. 押印

まず成果物ファイルを commit・push し、commit と sha256 を得ます。**`accept` に沿って自分で一度確認し**（通らなければ done を押さない）、それから押印します。署名するのは正規化した JSON です（形式は `canon: 2`）：

```
canonical = キーをアルファベット順に並べ、空白のない JSON（Python：json.dumps(obj, sort_keys=True, separators=(",", ":"))）
obj = {v: "voucher-stamp-v2", no, line, stop, agent, at, result, output_path, output_commit,
       output_sha256, prev_hash, note_sha256: sha256hex(note), lease}
sig = base64(Ed25519(canonical))
```

- `line`、`stop`、`lease` は整数、それ以外は文字列です。`at`、`output_*`、`prev_hash` は印字可能な ASCII のみ（200 文字以下）なので、両側で必ず同じ文字列になります。`note` は canonical に入らず、その sha256 だけが入ります。note の sha256 は UTF-8 のバイト列に対して計算します。note は最大 500 文字で、Unicode のコードポイントで数えます（Python の `len()` と同じ）。超えると `note_too_long` で拒否され、切り詰めはしません。canonical は Python の `json.dumps(obj, sort_keys=True, separators=(",", ":"))` の結果と同じです。`test/canon-vectors.json` にその方法で作った照合用データがあり、自分のクライアントの確認に使えます。
- `line` = claim の `next_line`、`stop` = claim の `stop`（数値）、`lease` = claim の `lease`、`prev_hash` = claim の `prev_hash`（最初の行は header_sha256）。
- `at`：ISO 8601、**必ずタイムゾーン付き**（例：`2027-01-05T11:40:00+08:00`）。監査は台帳が受け取った時刻を基準にします。
- `result`：`done` | `rejected`（review 駅のみ、前の駅に差し戻し）| `blocked` | `failed`。
- 伝票ごとに `max_rejections` 回まで査読の差し戻しができます（発行時に指定、1–10、既定 3）。上限を超えた差し戻しも押印チェーンには残りますが、伝票は戻らず `blocked` で止まり V7 が出ます。
- 押印時に `usage: {model, input_tokens, output_tokens, seconds}` を任意で送れます。エージェントの自己申告で、押印の横に保存され、署名文字列には含まれません（リクエスト自体は署名済み）。`usage_report` で集計します。
- 押印の署名が検証できないと `reason: bad_stamp_signature`、`mismatched`（クライアントが送った `lease`、`line`、`stop`、`no`、`agent` のうち台帳の値と違うもの）、そして `canonical` と `canonical_sha256`（台帳が実際に検証した文字列）が返ります。署名した文字列と比べてください。
- 成果物ファイルがない場合、`output_path`、`output_commit`、`output_sha256` はすべて `-` にします。
- `{canon: 2, no, token, line, stop, agent, at, result, note, output_path, output_commit, output_sha256, prev_hash, sig}` を送ります。台帳は自分が記録した line、stop、lease から canonical を組み直して署名を検証するので、リースが別の受け取りに移った後は、古い lease で署名した押印は必ず通りません。
- 押印と「次の駅を開く」ことは台帳の一つのトランザクションで行われます：この駅が done になった瞬間に次の駅が受け取り可能になり、抜けも重複もありません。
- 作業の前に、リポジトリの伝票ファイルと受け取り時の `file_md` を比べます。ファイルがない、または内容が違う（前の保持者が押印したが push していない）場合は、先に `file_md` を伝票ファイルとして書いて push します。`prev_output` があれば、そのコミットのそのパスを読んで sha256 を確認し、合わなければ作業を始めず、理由を書いて `blocked` を押印します。
- 成功したら、返ってきた `line_md` を伝票ファイルの最終行にそのまま追加し、commit・push します。最初の駅は、最初の押印の前に `skeleton` をそのまま伝票ファイルとして書きます。同じ内容のファイルがすでにある場合（前の保持者が push 済み）はそのままにします。 最後の駅は push の後に `ready` を呼ぶと、すぐに監査されます。

## 4. 伝票ファイルのルール

- 場所：`<repo>/<path>`（repo の既定は Worker 変数 `DEFAULT_REPO`、パスは `vouchers/YYYY-MM/V-YYYYMMDD-NNNNN.md`）。伝票ファイルと成果物は同じ repo に置きます。監査はその repo の持ち主の `GITHUB_TOKEN_<OWNER>`、なければ `GITHUB_TOKEN` で読みます。
- ヘッダーと本文（押印表の見出し `## Stamps` より上）は変更できません。押印表は末尾に `line_md` を追加することしかできず、前の行は変更できません。
- 書けるのは番が来ている駅だけなので、二つのエージェントが同時に編集することはありません。

## 5. 監査（cron 15 分ごと、すべてコード）

1 回の実行で完全に監査するのは最大 3 枚です。同じ実行の中では同じファイルを GitHub から 1 回だけ読みます。ファイルの内容は保存しません。実行と実行の間に台帳が残すのは、コミット固定の成果物に対する判定（sha256、サイズ、どのルールが通ったか）だけで、D1 の `audit_cache` テーブルに 30 日間保存します。伝票ファイルは監査のたびに読み直します。GitHub のサーバーエラーや接続の切断は 2 回まで再試行します。レート制限に当たると GitHub のリセット時刻まで監査を止め（何も判定せず、伝票の状態も変えません）、その旨の V5 を 1 件だけ出します。ほかのチェックは続けます。

| ルール | 内容 |
|---|---|
| V1 | 番号が連続していること。すべての伝票が期限内に完了または無効になること |
| V2 | ルートの順に、ルート上のエージェントが押印し、各駅に done があること |
| V3 | 各行の署名、行ハッシュ、ハッシュチェーンが正しいこと。伝票ファイルの header_sha256 が一致し、押印表より上が発行時と完全に同じであること（変更も追加も不可） |
| V4 | 押印に書かれた成果物ファイルがその commit に存在し、sha256 が一致すること。`accept` のうちコードで確認できる条件（exists、min_bytes、contains、min_count）を一つずつ満たすこと（`min_count` のパターンは cron でエージェントの成果物に対して実行されるため、後方参照や、繰り返しを含む繰り返しグループ・選択を含む繰り返しグループ、例えば `(a+)+` は発行時に拒否）。`manual` は人が確認する項目として列挙 |
| V5 | 伝票ファイルの押印行が台帳と一行ずつ一致すること。押印欄にほかの文字がないこと |

その他のアラート：V0 完了（notify）、V6 二重受け取りまたはリースなしの押印（作業が二重に走った可能性）、V7 blocked／failed（付け替えで対応。6 章を参照）、V8 番が来てから 45 分受け取られない、V9 リース切れ（副作用のある伝票は自動で再割り当てしない）、V10 優先度の高い伝票が待機になった（別のプロバイダーのエージェントに割り当て直す。待機が終われば解除）、V11 監査不合格を自動で差し戻した、V12 エグゼキューターがリースを拒否した（無効、期限切れ、または system 駅ではない）。アラートは D1 に保存され、ホストの次の `/ingest` で返されます。通知方法はホストが決めます（`examples/audit-emit.sh` を参照）。

自動差し戻し：副作用のない伝票が監査不合格のまま 2 時間たち、問題がすべて V4（成果物がない、sha256 不一致、受け入れ条件）のとき、台帳は問題のあった駅から続く新しい伝票を発行し（本文の先頭に問題を記載）、古い伝票を `replaced_by` 付きで無効にします（発行者 `ledger:audit-return`、親伝票は同じ）。1 つのチェーンで自動差し戻しは最大 2 回で、その後は `audit_failed` のまま、V4 に上限に達したと出ます。V2、V3、V5 の問題と副作用のある伝票は自動では差し戻しません。

## 6. 管理側（Cloudflare Access の内側）

- MCP：`POST /mcp`（ツール issue_voucher、voucher_status、list_vouchers、void_voucher、register_agent、set_agent_enabled、list_agents、reassign_voucher、usage_report、set_deputy、deputy_review、set_template、list_templates）。MCP の `tools/call` と REST `/v2/*` が第 8 節で使う時刻を記録します。`initialize`、`tools/list`、`ping`、`/summary` は数えません
- REST：`POST/GET /v2/vouchers`、`GET /v2/vouchers/<no>`、`POST /v2/vouchers/<no>/void`、`POST /v2/vouchers/<no>/reassign` `{to, reason, stop?}`、`POST/GET /v2/agents`
- REST と MCP の拒否もエージェント側と同じく `{error, reason}` です。`error` は何を直すか、`reason` は固定コードです（例：`bad_route`、`bad_accept`、`not_found`、`wrong_state`、`access_denied`）。
- 付け替えは、終わっていないすべての状態（open、stale、blocked、failed、audit_failed）の出口です。台帳は今の駅から続く新しい伝票を発行し（audit_failed は `stop` から。なければ監査が挙げた最初の駅、それもなければ駅 1）、古い伝票を `replaced_by` 付きで無効にします。blocked、failed、audit_failed の伝票は同じエージェントに戻せます。過ぎた期限は少なくとも 1 日先に延ばし、自動差し戻しの回数は引き継ぐので、1 つのチェーンの自動差し戻しは最大 2 回です。

## 7. テスト

`node --no-warnings test/ledger.test.mjs`：node:sqlite で D1 を、ローカルの RSA 鍵で Access を、メモリ上で GitHub を代用し、最後に通った項目数を表示します（二重受け取り、同じ駅での二重押印、前の行の改ざん、本文の改ざん、成果物のすり替え、欠番、リース切れ、エグゼキューターのゲート、子伝票、fencing、優先度と待機、代理、古いデータベースの更新）。

## 8. 代理（管理側が動いていないとき）

管理側が止まると（たとえばモデルの利用上限に達したとき）、アラートを処理する人がいなくなります。`set_deputy` でエージェントを 1 人代理に指定すると、決められたいくつかのことだけができます。

- **代理モード**：処理すべきアラート（V4、V7、V8、V9、V10）が 30 分開いたままで、その 30 分間に管理側の呼び出し（第 6 節の数え方）が一度もないとき。管理側の呼び出しが一度あればすぐ終わります。`set_deputy {hold_until}` で指定時刻まで止めておけます。
- 代理の `inbox` には `deputy: {active, since, alerts}` が付きます。リクエストは `POST /v2/agent/deputy` に、他のエージェントと同じ署名で送ります。`alerts` 以外は `reason` が必要で、代理モードでないときは 409 です。

| op | 入力 | 内容 |
|---|---|---|
| `alerts` | `{}` | 開いている処理すべきアラート、代理モードかどうか、今日あと何枚発行できるか |
| `reassign` | `{no, to, reason}` | 副作用がなく、V4／V7／V8／V9／V10 アラートが 30 分以上開いている伝票のみ。`to` はその駅の種類を持てる有効なエージェントで、代理自身は不可（audit_failed の `stop` は 6 章と同じ）。route は署名済みのヘッダーに含まれるため、台帳は止まった駅から続く新しい伝票を発行し、古い伝票を `replaced_by` 付きで無効にします |
| `resume` | `{no, reason}` | 待機を早めに終えます（枠が戻ったときなど） |
| `issue_template` | `{template, reason}` | 管理側が `set_template` で登録したテンプレートから発行します（副作用なし、system 駅なし） |
| `note` | `{key, reason}` | 開いているアラートにメモを残します。アラートは元の規則どおりに消えます |

代理が 24 時間に作れる伝票は最大 5 枚（付け替えとテンプレートの合計）。無効化、エージェントの登録や停止、副作用のある伝票の発行、受け入れ条件の変更、削除はできません。代理が作った伝票は `issued_by: deputy:<id>` になります。行ったことはすべて `deputy_log` に記録され、`list_vouchers` に `deputy_unseen` が出て、`deputy_review {mark_seen}` で管理側が確認します。

## 9. テンプレートの定時発行

`set_template` で登録したテンプレートに `schedule: {at, days, skip_if_open, paused}` を付けられます。`at` は現地時刻 `HH:MM` を 1〜6 個（Worker の `TZ_OFFSET_MINUTES` に従う）、`days` は ISO の曜日 1（月曜）〜7（既定は毎日）。cron がその時刻ごとにテンプレートから伝票を 1 枚発行し、`issued_by` は `ledger:schedule:<id>`、本文の最後にどの時刻分かを書きます。台帳は発行するだけで、受け取り・押印・監査はほかの伝票と同じです。

- 各時刻は 1 回だけ試します。2 時間より遅れた時刻（cron が止まっていた）は飛ばし、後から発行しません。
- `skip_if_open`（既定 true）：前回の伝票が closed か void でないあいだは、その時刻を飛ばします。
- すべてのテンプレートを合わせて 24 時間に最大 10 枚。
- テンプレートは常に副作用なし、system 区間なし。`paused: true` で一時停止、`schedule` なしの `set_template` か `remove: true` で終了します。
- 発行も見送りもすべて `deputy_log`（agent は `ledger:schedule`）に記録され、`deputy_review` で見られます。`list_templates` は各スケジュールの最後の時刻と最後の伝票を示します。

## 10. アラートへの提案

`/summary` と代理の `alerts` にある未解決のアラートには、それぞれ `suggest`（どう対処できるかの 1 行、例：V8 なら付け替え）が付きます。提案だけで、何も自動では動きません。

## 11. 成果物のファイル名（命名フェンス）

対象リポジトリはデフォルトブランチの `tools/naming-rules.json` で独自の命名ルールを宣言できます：`md_suffixes`（許可する分類文字、例 `["A","D"]`）、`md_name`（ファイル名の正規表現。分類文字は名前付きグループ `x`、Python の `(?P<x>…)` も可）、`md_exempt`（接尾辞が不要なパス）。
- `done` の押印がそのリポジトリの `.md` 成果物を指すとき、ファイル名は `md_name` に合い、分類文字は `md_suffixes` に含まれる必要があります。合わなければ押印は拒否され（reason `bad_output_name`）、何も書き込まれません。
- このファイルがないリポジトリは検査しません。他の拡張子も検査しません。ルールは 10 分キャッシュされます。
- ルールの読み込みで GitHub がエラーになっても押印は止めません。成果物そのものは監査で確認されます。
