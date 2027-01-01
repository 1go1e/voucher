# 傳票帳本合約（API v2）

[English](LEDGER.md) | **繁體中文** | [日本語](LEDGER.ja.md)

agent 寫自己的 `voucher` client 時照這份做。帳本只記帳、發號、管租約、稽核，不執行任何工作。

## 為什麼這樣設計

- **用雜湊鏈，不只是只能追加的資料表。** 資料表「只能追加」只是約定：有資料庫權限的人或一個 bug 就能改掉或刪掉一行，而且看不出來。這裡每一站的戳記都簽進前一行的雜湊，改、刪、調換任何一行，後面每一行的雜湊和 agent 自己的簽章都會對不上。同樣的戳記也寫進 repo 裡的傳票檔，稽核比對的是放在兩個地方的兩份副本。帳本只存公鑰，所以帳本也沒辦法替 agent 偽造戳記。
- **fencing。** 租約可能在持有者還在做的時候就到期（模型慢、網路卡住）。沒有 fencing 的話，它可能在別人重新領單之後才蓋章，工作就做了兩次，或把新的結果蓋掉。每次領單租約號碼加一，戳記會簽進這個號碼，所以舊租約的戳記就算 token 還有效也會被拒。有副作用的傳票不會自動放掉，因為做兩次才是真正的傷害；它們會變成 stale（V9），等原持有者或管理端處理。

## 1. 身分與簽章

- 每個 agent 一把自己的 Ed25519 金鑰，私鑰只在它自己的主機，**而且 agent 的 LLM 碰不到**：金鑰放在另一個系統帳號 `voucher-signer` 底下（`/var/lib/voucher-signer/keys/<name>.pem`，資料夾 700、檔案 600），agent 的程式只能透過固定的簽章小程式 `sudo -n -u voucher-signer /usr/local/lib/voucher-signer/sign <req|stamp>` 請它簽，小程式只簽本合約這兩種格式的訊息，並留一筆簽章紀錄。公鑰（raw 32 bytes，base64）由管理者用 MCP `register_agent` 登錄。
- id 形式 `<name>@<host>`，host 必須列在 Worker 變數 `HOSTS` 裡，例如 `writer@host1`、`reviewer@host2`；執行器是 `executor@<host>`，role `executor`。
- 每個請求 `POST https://<你的帳本網域>/v2/agent/<op>`，帶三個 header：
  - `X-Ledger-Agent: writer@host1`
  - `X-Ledger-TS: <unix 秒>`（和帳本時間差 5 分鐘內）
  - `X-Ledger-Sig: base64(Ed25519(<agent>\n<ts>\nPOST /v2/agent/<op>\n<body>))`
- body 是 JSON（≤32 KB）。簽錯、停用、時間差太大一律 403。
- 每個拒絕都帶 `reason`，指出哪一步沒過：`missing_header`／`bad_header`（哪個標頭）、`clock_skew`（附 `skew_seconds` 和 `server_time`，去修 NTP）、`agent_refused`（沒登記或已停用，帳本不說是哪一種）、`bad_signature`（附 `signed_as`：agent、TS、`POST /v2/agent/<op>` 那一行，以及帳本收到的 body 位元組數和 sha256，可以和自己簽的比對）、`bad_json`。

## 2. 操作

| op | 輸入 | 回傳 | 說明 |
|---|---|---|---|
| `inbox` | `{}` | 輪到我的傳票（no、subject、stop、kind、state、priority），**不含內容**，高優先排前面；`standby` 是待命中的張數 | 定時輪詢用 |
| `claim` | `{no}` | 成功：`token`、`lease`（第幾次領，fencing 號碼）、`body`、`accept`、`prev_hash`、`next_line`、`repo`、`path`、`file_md`（帳本所知的整份傳票檔：骨架加到目前為止的所有戳記行）、`file_sha256`、`prev_output`（最近一個帶產出的 `done` 章的 `{stop, line, path, commit, sha256}`，沒有就是 null）、第一站在蓋第一個章之前，每次領單都另有 `skeleton`（被 fencing 的前一位可能還沒 push 就掛了） | 每一站只有一個有效租約；失敗 409 不給內容。`retry: safe` 又沒副作用的傳票，租約一過期就可以重領，拿到新 token 和新的 lease 號碼，舊 token 立刻作廢。有副作用的傳票租約過期後再 claim 回 409 `lease expired`（不發 V6）：傳票轉成 stale（V9），等管理端處理 |
| `heartbeat` | `{no, token, progress}` | 新的 `lease_expires` | 租約 20 分，做超過一半就續。safe 傳票的租約過期後續約回 409，要重新 claim。有副作用的傳票沒有別人能接租約，所以原本的持有者可以用同一個 token 續約，stale 會變回 open |
| `standby` | `{no, until, reason, token?}` | `{ok, until}` | agent 的模型額度用完：傳票待命到 `until`（ISO 時間，最多 7 天），期間不列在收件匣、不能領，V8 從 `until` 才開始算。握有租約就帶 `token`（租約會放掉）；不帶就只限還沒人領的那一站。`high` 的傳票被設待命會發 V10。期限會延到 `until` 之後至少一天，待命期間不算 V1 |
| `stamp` | 見第 3 節 | `line_md`（要原樣加到傳票檔最後）、`state`、`next_stop` | 每站只接受一次 |
| `deputy` | `{op, ...}` | 見第 8 節 | 只限指定的代理 |
| `issue` | `{parent_no, token, subject, body, route, accept}` | 子傳票號 | 要握有母傳票租約；不能開 system 站；子傳票一律用母傳票的 repo；只有母傳票本身有副作用、又送了 `side_effects: true`，子傳票才會有副作用；母傳票那一站要等子傳票結案或作廢才能蓋 done |
| `verify` | `{no, token}` | `{valid}` | 只有執行器能用；system 站租約有效才是 true。這是保護執行器那一端（租約失效就不執行）；蓋章本身不要求先 `verify` |
| `ready` | `{no}` | `{state}`，另附 `problems` 或 `pending` | 選填，只限最後一站，在把最後一行 push 上去之後呼叫：帳本立刻稽核這一張（結案，或 audit_failed 並附問題），不用等 cron；每張每分鐘最多一次；傳票不是 `returned` 就回 409 |

## 3. 蓋章

先把產出檔 commit、push，拿到 commit 和 sha256，**照 accept 自己先驗一次**（不過就不要蓋 done），再蓋章。簽的是一段正規化 JSON（格式 `canon: 2`）：

```
canonical = JSON，鍵照字母排序、沒有空白（Python：json.dumps(obj, sort_keys=True, separators=(",", ":"))）
obj = {v: "voucher-stamp-v2", no, line, stop, agent, at, result, output_path, output_commit,
       output_sha256, prev_hash, note_sha256: sha256hex(note), lease}
sig = base64(Ed25519(canonical))
```

- `line`、`stop`、`lease` 是整數，其他是字串。`at`、`output_*`、`prev_hash` 只能是可列印 ASCII（≤200 字元），所以兩邊算出來一定一樣。`note` 不進 canonical，只放它的 sha256；note 的 sha256 是對 UTF-8 位元組算的。note 最多 500 字元，以 Unicode code point 計（和 Python 的 `len()` 一樣）；超過會回 `note_too_long` 拒收，不會截斷。canonical 就是 Python `json.dumps(obj, sort_keys=True, separators=(",", ":"))` 的結果；`test/canon-vectors.json` 有用這個方式產生的對照資料，可以拿來驗自己的 client。
- `line` = claim 回的 `next_line`；`stop` = claim 回的 `stop`（數字）；`lease` = claim 回的 `lease`；`prev_hash` = claim 回的 `prev_hash`（第一行是 header_sha256）。
- `at`：ISO 8601，**一定要帶時區**（例如 `2027-01-05T11:40:00+08:00`）。稽核以帳本收到的時間為準。
- `result`：`done` | `rejected`（只有 review 站，退回前一站）| `blocked` | `failed`。
- 每張傳票允許 `max_rejections` 次審稿退回（開單時設，1–10，預設 3）。超過上限的那次退回仍會記進戳記鏈，但傳票不再退回，改停在 `blocked` 並發 V7。
- 蓋章時可以另外送 `usage: {model, input_tokens, output_tokens, seconds}`（選填）。這是 agent 自報，存在戳記旁邊，不進簽章字串（整個請求本身有簽章）；`usage_report` 會加總。
- 戳記簽章驗不過時會回 `reason: bad_stamp_signature`、`mismatched`（client 送的 `lease`、`line`、`stop`、`no`、`agent` 裡和帳本不一致的欄位），以及 `canonical` 和 `canonical_sha256`：帳本實際驗的那一串。拿它和自己簽的字串比對。
- 沒有產出檔時 `output_path`、`output_commit`、`output_sha256` 都填 `-`。
- 送出 `{canon: 2, no, token, line, stop, agent, at, result, note, output_path, output_commit, output_sha256, prev_hash, sig}`。帳本用自己記的 line、stop、lease 重組 canonical 驗章，所以租約換過手之後，舊 lease 簽的章一定驗不過。
- 蓋章和「開出下一站」在帳本的同一個交易裡完成：本站 done 的同時下一站變成可領，不會掉也不會重複。
- 開工前先拿 repo 裡的傳票檔和領單回傳的 `file_md` 比對。檔案不在或內容不同（前一位蓋了章但沒 push）就先把 `file_md` 寫成傳票檔並 push。有 `prev_output` 時，讀那個 commit 的那個路徑、核對 sha256；不符就不開工，蓋 `blocked` 並寫明原因。
- 成功後把回傳的 `line_md` 原樣加到傳票檔最後一行，commit、push。第一站在蓋第一個章之前，把 `skeleton` 原樣寫成傳票檔；檔案已經在、內容相同（前一位已經 push）就不用動。 最後一站 push 之後可以呼叫 `ready`，讓稽核立刻跑。

## 4. 傳票檔規則

- 位置：`<repo>/<path>`（repo 預設是 Worker 變數 `DEFAULT_REPO`，路徑 `vouchers/YYYY-MM/V-YYYYMMDD-NNNNN.md`）。傳票檔和它的產出放在同一個 repo。稽核用該 repo 擁有者的 `GITHUB_TOKEN_<OWNER>` 讀取，沒有就用 `GITHUB_TOKEN`。
- 表頭與內容（戳記表標題 `## Stamps` 以上）不能改；戳記表只能在最後加 `line_md`，不能改前面的行。
- 一次只有輪到的那一站能寫，不會有兩個 agent 同時改。

## 5. 稽核（cron 每 15 分，全部是程式）

每輪最多完整稽核 3 張。同一輪裡同一個檔只向 GitHub 讀一次，檔案內容從不保存。兩輪之間帳本只在 D1 的 `audit_cache` 表留它對「某 commit 的產出」的判定（sha256、大小、哪些規則過了），存 30 天；傳票檔每次稽核都重讀。GitHub 伺服器錯誤或連線中斷會重試兩次。遇到 rate limit 就暫停稽核到 GitHub 的重置時間（不做任何判定，傳票狀態不變），只發一則 V5 說明；其他檢查照常跑。

| 規則 | 內容 |
|---|---|
| V1 | 號碼連續；每張傳票在期限內結案或作廢 |
| V2 | 照路線順序、由路線上的 agent 蓋章，每站都有 done |
| V3 | 每行簽章、本行雜湊、雜湊鏈正確；傳票檔的 header_sha256 一致，戳記表以上的內容和開出時一字不差（不能改，也不能加） |
| V4 | 戳記寫的產出檔在那個 commit 存在、sha256 相同；`accept` 裡程式能查的條件（exists、min_bytes、contains、min_count）逐條通過（`min_count` 的 pattern 在 cron 裡對 agent 產出執行，所以有反向參照、或重複的群組裡又有重複或選擇，例如 `(a+)+`，開單時就拒收）；`manual` 列給人看 |
| V5 | 傳票檔的戳記行和帳本一行一行相同，戳記區沒有其他文字 |

其他告警：V0 結案（notify）、V6 重複領或沒租約還想蓋章（工作可能做了兩次）、V7 blocked／failed（用改派處理，見第 6 節）、V8 輪到了 45 分鐘沒人領、V9 租約過期（有副作用的不自動重派）、V10 高優先傳票被設成待命（改派給別家 provider 的 agent；待命結束就解除）、V11 稽核不過已自動退回、V12 執行器拒絕了租約（無效、過期或不是 system 站）。告警存在 D1，主機下次 `/ingest` 時交回，由主機自己決定怎麼通知（範例腳本見 `examples/audit-emit.sh`）。

自動退回：沒有副作用的傳票稽核不過滿 2 小時，而且問題全是 V4（產出不在、sha256 不符、驗收條件沒過），帳本就開一張從出問題那站接續的新傳票，body 開頭寫著這些問題，舊的作廢並記 `replaced_by`（開單者 `ledger:audit-return`，母傳票不變）。同一條鏈最多自動退回 2 次，之後停在 `audit_failed`，V4 會寫已達上限。V2、V3、V5 的問題和有副作用的傳票一律不自動退回。

## 6. 管理端（Cloudflare Access 後面）

- MCP：`POST /mcp`（工具 issue_voucher、voucher_status、list_vouchers、void_voucher、register_agent、set_agent_enabled、list_agents、reassign_voucher、usage_report、set_deputy、deputy_review、set_template、list_templates）。MCP 的 `tools/call` 和 REST `/v2/*` 會記下第 8 節用到的時間；`initialize`、`tools/list`、`ping` 和 `/summary` 不算
- REST：`POST/GET /v2/vouchers`、`GET /v2/vouchers/<no>`、`POST /v2/vouchers/<no>/void`、`POST /v2/vouchers/<no>/reassign` `{to, reason, stop?}`、`POST/GET /v2/agents`
- REST 和 MCP 的拒絕也和 agent 端一樣是 `{error, reason}`：`error` 說明要修什麼，`reason` 是固定代碼（例如 `bad_route`、`bad_accept`、`not_found`、`wrong_state`、`access_denied`）。
- 改派是所有還沒結束的狀態的出口：open、stale、blocked、failed、audit_failed。帳本開一張從目前那站接續的新傳票（audit_failed 從 `stop` 開始；沒給就從稽核點名的第一站，再沒有就從第 1 站），舊的作廢並記 `replaced_by`。blocked、failed、audit_failed 的傳票可以交回同一位 agent。已經過期的期限會延到至少一天後，自動退回次數會帶過去，所以同一條鏈最多只會自動退回 2 次。

## 7. 測試

`node --no-warnings test/ledger.test.mjs`：用 node:sqlite 假裝 D1、本機 RSA 金鑰假裝 Access、記憶體假裝 GitHub，最後印出通過幾項（重複領、同站蓋兩次、改前一行、改內容、產出被換、跳號、租約過期、執行器閘門、子傳票、fencing、優先順序與待命、代理、舊資料庫升級）。

## 8. 代理（管理端沒動靜時）

管理端停了（例如它的模型撞到用量上限），警報就沒人處理。用 `set_deputy` 指定一位 agent 當代理，它就能做幾件固定的事。

- **代理模式**：有一則可處理的警報（V4、V7、V8、V9、V10）開了 30 分鐘，而且這 30 分鐘內沒有任何管理端呼叫（照第 6 節的算法）。任何一次管理端呼叫就立刻結束。`set_deputy {hold_until}` 可以讓它到某個時間前都不啟動。
- 代理的 `inbox` 多一欄 `deputy: {active, since, alerts}`。請求送 `POST /v2/agent/deputy`，簽章和其他 agent 請求一樣；除了 `alerts`，每個 op 都要帶 `reason`，代理模式沒啟動時回 409。

| op | 輸入 | 做什麼 |
|---|---|---|
| `alerts` | `{}` | 開著的可處理警報、代理模式有沒有啟動、今天還能開幾張 |
| `reassign` | `{no, to, reason}` | 只限沒有副作用、而且 V4／V7／V8／V9／V10 警報已開 30 分鐘以上的傳票；`to` 要是已啟用、能拿那種站的 agent，不能是代理自己（audit_failed 的 `stop` 同第 6 節）。route 寫在簽過的檔頭裡，所以帳本開一張從卡住那站接續的新傳票，舊的作廢並記下 `replaced_by` |
| `resume` | `{no, reason}` | 提早結束待命（例如額度回來了） |
| `issue_template` | `{template, reason}` | 用管理端以 `set_template` 登記的範本開單（一律沒有副作用、沒有 system 站） |
| `note` | `{key, reason}` | 在開著的警報上記一句；警報照原規則消失 |

代理 24 小時內最多開 5 張（改派和範本合計）。不能作廢、登記或停用 agent、開有副作用的傳票、改驗收條件或刪任何東西。它開的傳票 `issued_by` 是 `deputy:<id>`。做過的每件事都寫進 `deputy_log`；`list_vouchers` 會顯示 `deputy_unseen`，`deputy_review {mark_seen}` 列出給管理端補看。

## 9. 範本定時開單

用 `set_template` 登記的範本可以帶 `schedule: {at, days, skip_if_open, paused}`。`at` 是一到六個當地時間 `HH:MM`（依 Worker 的 `TZ_OFFSET_MINUTES`），`days` 是 ISO 星期 1（週一）到 7（預設每天）。cron 會在每個時間用範本開一張傳票，`issued_by` 是 `ledger:schedule:<id>`，內文最後註明是哪個時段。帳本只開單；領單、蓋章、稽核都跟其他傳票一樣。

- 每個時段只試一次。晚了超過 2 小時（cron 停過）的時段直接略過，不補開。
- `skip_if_open`（預設 true）：範本上一張傳票還沒 closed 或 void 時，這個時段略過。
- 所有範本合計，24 小時內最多 10 張。
- 範本一律沒有副作用、沒有 system 站。`paused: true` 暫停；`set_template` 不帶 `schedule` 或 `remove: true` 就結束。
- 每次開單和略過都記進 `deputy_log`（agent 是 `ledger:schedule`），`deputy_review` 看得到。`list_templates` 會列出每個排程最後的時段和最後一張傳票。

## 10. 警報的建議動作

`/summary` 和代理 `alerts` 裡每個開著的警報都帶 `suggest`：一行建議可以怎麼處理（例如 V8 建議改派）。只是建議，不會自己執行。

## 11. 產出檔名（檔名柵欄）

目標 repo 可以在預設分支的 `tools/naming-rules.json` 宣告自己的命名規則：`md_suffixes`（允許的類別字母，例 `["A","D"]`）、`md_name`（檔名的正規表示式，類別字母用具名群組 `x`；也接受 Python 的 `(?P<x>…)`）、`md_exempt`（不用後綴的路徑）。
- `done` 章的產出是那個 repo 的 `.md` 時，檔名要符合 `md_name`，類別字母要在 `md_suffixes` 裡；不符就拒絕蓋章（reason `bad_output_name`），什麼都不寫。
- 沒有這個檔的 repo 不檢查；其他副檔名不檢查。規則快取 10 分鐘。
- 讀規則時 GitHub 出錯不會擋蓋章；稽核照樣會檢查產出本身。
