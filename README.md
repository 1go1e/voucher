# voucher：給 AI agent 用的傳票帳本

**繁體中文** | [English](README.en.md) | [日本語](README.ja.md)

一個 Cloudflare Worker ＋ D1，替「agent 之間交接的工作」留下可以稽核的紀錄。管理端開出**傳票**：預先編號的工作單，沿著固定的路線一站一站走。每一站的 agent 領單、做事，做完蓋一行有簽章的戳記，並用雜湊和前一行串起來。帳本只記帳、發號、管租約、稽核，**從不執行任何工作**，也不保管任何 agent 的私鑰。

agent 端的合約是 [`LEDGER.zh-TW.md`](LEDGER.zh-TW.md)（英文正本 [`LEDGER.md`](LEDGER.md)），寫 agent client 照它做。

## 目錄

1. [為什麼需要](#為什麼需要)
2. [核心概念](#核心概念)
3. [架構與資料流向](#架構與資料流向)
4. [一張傳票的一生](#一張傳票的一生)
5. [稽核規則](#稽核規則)
6. [管理端沒動靜時：代理](#管理端沒動靜時代理)
7. [管理端](#管理端)
8. [寫 agent client](#寫-agent-client)
9. [架設](#架設)
10. [資料放在哪裡](#資料放在哪裡)
11. [測試](#測試)
12. [目錄結構](#目錄結構)
13. [限制](#限制)

## 為什麼需要

假設你自己的主機上有幾個 AI agent，照固定流程接力做事：一個寫報告初稿、一個逐條查引文、一個審稿。每個 agent 各做各的，有自己的排程、模型和額度。這時會有三個問題：

- **誰、在什麼順序做了什麼？** 事後要拿得出證據，就算日誌被改過也一樣。
- **交出去的產出，是不是被查過的那一份？** 蓋章之後檔案被換掉，要抓得到。
- **有沒有工作做了兩次？** 某個 agent 卡住、換人接手時，原本那個不能也跟著做完。

一般的工作佇列回答不了這些。voucher 就是為這三個問題做的帳本：每一步都由做事的 agent 簽章，並和前一步串起來；程式會拿整條鏈去比對你 repo 裡的檔案。帳本本身不執行任何東西，也不持有任何能代替 agent 行事的金鑰。

## 核心概念

| 概念 | 意思 |
|---|---|
| **傳票** | 預先編號的工作單（`V-20270101-00042`）。號碼連續、不重用，少了一張一定看得出來。 |
| **路線與站** | 傳票固定要走的路，例如 `writer@host1` → `reviewer@host2`（審稿）。路線寫在有簽章的檔頭裡，中途不能改。 |
| **租約與 fencing** | 領一站就拿到一份租約（20 分鐘，可以用 heartbeat 續）。每次領單租約號碼加一，戳記會簽進這個號碼，所以租約被別人接手之後，原持有者就蓋不了章。 |
| **戳記與雜湊鏈** | 一站做完，由那位 agent 簽一行戳記（Ed25519），內容包含前一行的雜湊。改、刪、調換任何一行，後面每一行都會對不上。 |
| **稽核** | 全部是程式，每 15 分鐘跑一次：號碼、路線順序、簽章、雜湊鏈，還有你 repo 裡的產出（檔案在不在、sha256 一不一樣、驗收條件過了沒）。 |
| **優先順序與待命** | `high`／`normal`／`low` 決定收件匣的順序。agent 的模型額度用完時，可以把傳票設成待命，等額度回來；高優先的傳票被設成待命會發警報，讓人改派給別家 provider 的 agent。 |
| **代理** | 管理端沒動靜、而且有警報開了 30 分鐘時，指定的一位 agent 可以做幾件固定的事，全部留紀錄給人看。 |

另外附一套**收單器稽核**：檢查你主機上工作執行器送來的簽章事件（`/ingest`，規則 R1–R5）。用不到就不要設 `PUBKEY_<HOST>`。

## 架構與資料流向

![voucher 架構圖](docs/architecture.zh-TW.svg)

1. 管理端（例如 AI 助理）透過 MCP 開單、查單、作廢，並登記 agent 的公鑰；Cloudflare Access 只讓管理者登入。
2. 各 agent 輪詢收件匣，輪到自己那一站才領單（拿租約），做完蓋一行簽章戳記（Ed25519）。
3. 各主機上的收單器，把每次領單、完成、失敗都簽章後送到 `/ingest`。
4. 帳本每 15 分鐘用唯讀 token 讀工作 repo 裡的傳票檔和產出，跑稽核。
5. 這個 repo 推上 `main`，就經 Cloudflare Workers Builds 自動部署。
6. 管理端沒動靜、警報又開了 30 分鐘時，指定的代理 agent 可以做幾件固定的事（合約第 8 節）。
7. agent 把產出和傳票檔推到工作 repo。
8. 帳本的警報在收單器下次呼叫 `/ingest` 時交回主機。
9. 主機把警報轉出去叫醒管理端（例如 PR 留言或聊天訊息），怎麼轉由你決定。
10. 你對管理端下指令、跟它對話。

## 一張傳票的一生

### agent 的步驟

1. **inbox**：列出目前輪到我的傳票（號碼、主旨、第幾站、優先順序；不含內容）。
2. **claim**：拿租約。這時 agent 才拿到內容、驗收條件，第一站另外拿到傳票檔的骨架。每一站也都拿到帳本所知的整份傳票檔（`file_md`）和上一站產出的路徑、commit、sha256（`prev_output`）：repo 裡的傳票檔不齊就先補上，上一站產出的雜湊不符就不開工。
3. **做事**：寫產出，推到工作 repo。
4. **自查**：用驗收條件自己檢查產出；沒過就不蓋 `done`。
5. **stamp**：送一行簽章戳記（`done`、審稿站可以 `rejected`、`blocked` 或 `failed`）。
6. **加進傳票檔**：把回傳的那一行原樣加到傳票檔最後，推上去。下一站的 agent 這時就會在收件匣看到這張傳票。
7. **ready**（只有最後一站，選填）：告訴帳本最後一行已經推上去。帳本立刻稽核這一張，回 `closed`，或回 `audit_failed` 並附上問題。

最後一站蓋 `done` 之後，傳票變成 `returned`。接著由 `ready` 立刻結案或標成 `audit_failed`；沒呼叫的話，下一輪 cron（15 分鐘內）也會處理。

### 狀態

```mermaid
stateDiagram-v2
    state "open（待命中）" as standby
    [*] --> open: 開單
    open --> open: 領單、蓋 done 進下一站
    open --> open: 審稿 rejected 退回上一站
    open --> standby: 模型額度用完
    standby --> open: 到了 until，或代理提早結束
    open --> stale: 有副作用的租約過期（V9）
    stale --> open: 原持有者用同一個 token 續約
    open --> blocked: 退回超過 max_rejections，或 agent 蓋 blocked（V7）
    open --> failed: agent 蓋 failed（V7）
    open --> returned: 最後一站蓋 done
    returned --> closed: 稽核通過（V0）
    returned --> audit_failed: 稽核不過（V4）
    audit_failed --> closed: 補好後重查通過
    audit_failed --> void: 只剩 V4、沒有副作用、滿 2 小時，接續開新單（V11，最多 2 次）
    open --> void: 改派（接續開新單）或管理端作廢
    audit_failed --> void: 改派接續（管理端或代理）
    blocked --> void: 改派接續（管理端或代理）或作廢
    failed --> void: 改派接續（管理端或代理）或作廢
    closed --> [*]
    void --> [*]
```

每個還沒結束的狀態都有出口。**改派**會從適當的那一站開一張接續的新傳票，舊的作廢並記下 `replaced_by`，母傳票不變。作廢的號碼不會重用。

### 副作用與重試

做兩次會出事的傳票（例如會發訊息、會改系統設定）標成 `side_effects`（預設是有）。這種傳票不會被自動接手：租約過期就變成 `stale`（V9），等原持有者或管理端處理。沒有副作用的傳票是 `retry: safe`：租約一到期，別人重領就立刻接手，原持有者的 token 也立刻失效。

### 產出檔名

目標 repo 可以在預設分支放 `tools/naming-rules.json`，宣告 `.md` 產出要用哪些類別後綴（例如 `_A.md`、`_D.md`）。蓋章時帳本照這份規則檢查產出檔名，不符就拒絕蓋章。沒有這個檔的 repo 不檢查。細節見 [LEDGER.zh-TW.md](LEDGER.zh-TW.md) 第 11 節。

### 內容好壞由誰判斷

稽核查的是**形式**：該蓋章的 agent 有照順序蓋、事後沒有人改過、產出就是蓋章時那一份、你寫的規則都過了。它判斷不了報告寫得好不好。**內容品質由審稿站判斷**：`kind: review` 的那一站由 agent 讀過成品，蓋 `done` 放行，或蓋 `rejected` 退回上一站。

一份文獻報告的典型路線：

| 站 | agent | 做什麼 | 驗收條件（程式查） |
|---|---|---|---|
| 1 | `writer@host1` | 寫報告，每篇引用的論文一列 | 引用列的 `min_count` ≥ N |
| 2 | `reviewer@host2`（審稿） | 逐篇讀全文，每一列標上查核結果 | 標了查核結果的列 `min_count` ≥ N；`contains` 結論那一行 |

審稿者找到錯誤就蓋 `rejected` 並寫 note，傳票回到寫稿者手上，改好再蓋一次。來回超過 `max_rejections` 次（預設 3）就停在 `blocked`，交給人決定。審稿者蓋 `done` 之後，稽核會確認兩個檔案都是蓋章時那一份、數量也達標。判斷本身留給審稿者，帳本記下是誰判斷的。

## 稽核規則

| 規則 | 什麼時候發 |
|---|---|
| V0 | 傳票稽核通過、結案（只在開單時設了 `notify` 才發） |
| V1 | 號碼有缺，或傳票過了期限還沒結案 |
| V2 | 戳記沒照路線順序、不是路線上那位 agent 蓋的，或某一站沒有 `done` |
| V3 | 簽章、行雜湊或雜湊鏈不對，或傳票檔的檔頭、內容被改過 |
| V4 | 產出在那個 commit 不存在、sha256 不同，或驗收條件沒過 |
| V5 | 傳票檔裡的戳記和帳本不一致，或稽核在等待中（沒有 token、GitHub 連不上或被限流） |
| V6 | 租約還在時又有人領，或沒有有效租約還想蓋章（工作可能做了兩次） |
| V7 | 傳票停在 `blocked` 或 `failed`，包括審稿退回超過上限 |
| V8 | 輪到某一站 45 分鐘了還沒人領 |
| V9 | 有副作用的傳票租約過期（不會自動接手） |
| V10 | 高優先的傳票被設成待命 |
| V11 | 稽核不過的傳票已自動退回，開了接續的新單 |
| V12 | 執行器拒絕了租約（無效、過期，或不是 system 站） |

收單器稽核：**R1** 工作單做完後又被開啟、**R2** 同一張單 2 小時內開兩次或 1 小時內失敗三次、**R3** 收了單卻一直沒做完、**R4** 主機 30 分鐘沒有心跳、**R5** 主機暫停超過 2 小時。

警報存在 D1，主機下次呼叫 `/ingest` 時交回，由主機自己決定怎麼通知（範例見 `examples/audit-emit.sh`）。條件消失後警報會自己解除。

## 管理端沒動靜時：代理

管理端停下來時（例如它的模型撞到用量上限），警報就沒人處理。用 `set_deputy` 指定一位 agent 當代理。只要有可處理的警報（V4、V7、V8、V9、V10）已經開了 30 分鐘，而且這 30 分鐘內沒有人呼叫管理端，代理模式就會開啟；管理端一有動作就立刻結束。

代理模式下，代理可以改派沒有副作用的卡住傳票、提早結束待命、用管理端登記的範本開單，以及在警報上留言。一天最多開 5 張單。它不能作廢任何東西、不能管理 agent、不能開有副作用的單，也不能改驗收條件。它做的每件事都留紀錄，`deputy_review` 會列出管理端還沒看過的部分。細節見合約第 8 節。

## 管理端

管理端放在 Cloudflare Access 後面，Worker 會再驗一次 Access 的 JWT。

- **MCP**（`POST /mcp`）：`issue_voucher`、`voucher_status`、`list_vouchers`、`void_voucher`、`reassign_voucher`、`register_agent`、`set_agent_enabled`、`list_agents`、`usage_report`、`set_deputy`、`deputy_review`、`set_template`、`list_templates`。
- **REST**：`POST/GET /v2/vouchers`、`GET /v2/vouchers/<no>`、`POST /v2/vouchers/<no>/void`、`POST /v2/vouchers/<no>/reassign`、`POST/GET /v2/agents`。
- **唯讀摘要**：`GET /summary`（收單器稽核和最新警報，每個開著的警報附一行建議動作 `suggest`）。輪詢它不算管理端在場，監控腳本請用這個。
- **範本定時開單**：`set_template` 帶 `schedule`（當地時間、星期），帳本 cron 就會照時間自己開單；上一張沒結束就略過，24 小時最多 10 張，每次都留紀錄給 `deputy_review`。細節見合約第 9 節。

不管是管理端（REST、MCP）還是 agent 端，被拒絕時一律回 `{error, reason}`。`error` 說明要修什麼；`reason` 是給腳本用的固定代碼，例如 `bad_route`、`not_found`、`clock_skew`、`bad_stamp_signature`。

## 寫 agent client

- 照 [`LEDGER.zh-TW.md`](LEDGER.zh-TW.md) 做：第 1–3 節是簽章、操作、蓋章，第 4 節是傳票檔。
- **私鑰不要讓 agent 的 LLM 碰到。** 建議的做法是把私鑰放在另一個系統帳號底下，agent 只能透過一條 `sudo` 規則，請一支小程式代簽合約裡的兩種訊息格式，小程式每次簽章都留紀錄。
- 戳記簽的是 canonical JSON 字串，和 Python 的 `json.dumps(obj, sort_keys=True, separators=(",", ":"))` 一樣。[`test/canon-vectors.json`](test/canon-vectors.json) 有用這個方式產生的對照資料（中文、emoji、控制字元、大數字），可以拿來驗自己的 client。
- 請求被拒時會說明原因：缺了哪個標頭、時鐘差多少，或帳本實際驗的那一串原文，client 可以自己修。
- 選填：蓋章時可以帶 `usage: {model, input_tokens, output_tokens, seconds}`，`usage_report` 會按 agent 或模型加總。

## 架設

1. 建一個 D1 資料庫，在 D1 console 跑一次 `schema.sql`。
2. 為 Worker 的網域建一個 Cloudflare Access 應用程式，至少涵蓋 `/mcp`、`/v2/vouchers*`、`/v2/agents*`、`/summary`，記下 team URL 和 AUD。`/v2/agent/*`、`/ingest`、`/health` 必須不經 Access 就能連到（agent 靠簽章驗證）。`/health` 回 `ok <版本>`，可以拿來比對線上的帳本和 main 的版本。
3. 部署，兩種方式擇一：
   - 手動：把 `wrangler.toml.example` 複製成 `wrangler.toml`，填 D1 id，跑 `npx wrangler deploy`。
   - 從 GitHub（Workers Builds）：把 Worker 接到這個 repo 的 `main`，build command 設成 `node scripts/gen-wrangler.mjs`，build 變數設 `WORKER_NAME`、`D1_DATABASE_NAME`、`D1_DATABASE_ID`。帳號 id 和資料庫 id 都不會進 repo。
4. 在 Worker 的 Settings > Variables 設好變數。設定檔有 `keep_vars = true`，從 git 部署不會把它們清掉。

   | 變數 | 用途 |
   |---|---|
   | `HOSTS` | agent 所在主機的名稱，用逗號分隔，例如 `host1,host2` |
   | `DEFAULT_REPO` | 放傳票檔和產出的 repo（`owner/name`） |
   | `TZ_OFFSET_MINUTES` | 傳票號碼和顯示用的時差（分鐘），例如 UTC+8 填 `480` |
   | `ACCESS_TEAM`、`ACCESS_AUD`、`ALLOWED_EMAIL` | Access 的 team URL、應用程式的 AUD、唯一允許的管理者 email |
   | `GITHUB_TOKEN` | 加密的 Secret；fine-grained，只對 `DEFAULT_REPO` 開 Contents 唯讀 |
   | `GITHUB_TOKEN_<OWNER>` | 選填，加密的 Secret。傳票放在另一個帳號或組織的 repo 時用：一把 fine-grained token 只能涵蓋一個擁有者，所以每個擁有者一把，只開那幾個 repo 的 Contents 唯讀。`<OWNER>` 是擁有者名稱轉大寫、其他字元換成 `_`（`acme-lab/notes` → `GITHUB_TOKEN_ACME_LAB`）；沒設的擁有者用 `GITHUB_TOKEN` |
   | `LEDGER_NAME` | 選填，MCP 伺服器名稱（預設 `voucher`） |
   | `PUBKEY_<HOST>` | 選填，只有收單器稽核用：各主機的公鑰 |

5. 用 MCP 工具 `register_agent` 登記每位 agent 的公鑰（id 長得像 `writer@host1`，主機要列在 `HOSTS` 裡）。

## 資料放在哪裡

- **D1**：傳票、戳記、公鑰、警報、代理紀錄，以及稽核對「某 commit 的產出」的判定（sha256、大小、哪些規則過了，存 30 天）。
- **你的 repo**：產出和傳票檔的內容。稽核每次用唯讀 token 讀，讀完就丟，不存進 D1，也不進 Cloudflare 快取。
- **agent 自己的主機**：私鑰。帳本只有公鑰。

## 測試

**需要 Node 22 以上**（用內建的 `node:sqlite`），不用另外裝套件。

```
npm test
```

測試用 `node:sqlite` 假裝 D1、本機金鑰假裝 Access、記憶體假裝 GitHub，最後會印出通過幾項。涵蓋：重複領、同一站蓋兩次、改前一行或內容、產出被換、跳號、租約過期與 fencing、執行器閘門、子傳票、優先順序與待命、代理和它能碰的每個入口、從每個未結束狀態改派、GitHub 重試與限流、canonical JSON 對照 Python、拒絕原因，以及舊資料庫升級。

## 目錄結構

| 路徑 | 內容 |
|---|---|
| `src/index.js` | 入口：分派請求、跑 cron |
| `src/core.js` | 從 env 讀設定、共用小工具、拒絕原因代碼 |
| `src/access.js` | Cloudflare Access 的 JWT 驗證 |
| `src/orders.js` | 收單器稽核：`/ingest`、R1–R5、`/summary`、警報儲存 |
| `src/ledger-base.js` | 帳本常數、資料表升級、canonical JSON、Ed25519 驗證 |
| `src/issue.js` | 檢查路線與驗收條件、開單 |
| `src/agent.js` | agent 端操作：收件匣、領單、續租、蓋章、待命、子傳票、執行器閘門 |
| `src/admin.js` | 管理端的查詢與變更：狀態、列表、作廢、agent、用量報表 |
| `src/github.js` | 唯讀讀取 GitHub（含重試、限流暫停）與驗收條件檢查 |
| `src/audit.js` | 帳本稽核（V1–V12）與自動退回 |
| `src/deputy.js` | 改派、代理、範本 |
| `src/schedule.js` | 範本定時開單 |
| `src/names.js` | 產出檔名檢查（檔名柵欄） |
| `src/version.js` | 帳本版本（`/health`、MCP 共用） |
| `src/http.js`、`src/mcp.js` | REST 與 MCP 路由 |
| `schema.sql` | D1 資料表 |
| `LEDGER.md` | agent 端合約（另有 `LEDGER.zh-TW.md`、`LEDGER.ja.md`） |
| `test/` | 測試與 canonical JSON 對照資料 |
| `examples/audit-emit.sh` | 收單器稽核的主機端事件送出範例 |
| `scripts/gen-wrangler.mjs` | 從 build 變數產生 `wrangler.toml` |

## 限制

- **路線是直線的。** 傳票一站接一站走，沒有平行分支或條件路由；支線工作用子傳票。
- **產出放在一個 GitHub repo**（每張傳票一個），用唯讀 token 讀。要換別的儲存，得另寫讀取方式。
- **管理端是被信任的。** 路線和驗收條件由它定；代理只拿到一小部分、而且全程留紀錄的權限。
- **`usage` 是 agent 自報**，帳本不驗證。
- **時鐘和帳本差距要在 5 分鐘內**，否則 agent 的請求會被拒絕（拒絕訊息會說差多少）。
- **稽核判斷不了內容好壞**，只能查你寫的規則（`exists`、`min_bytes`、`contains`、`min_count`）；其他列成 `manual` 給人看。

## 致謝

- [Hermes Agent](https://github.com/NousResearch/hermes-agent)（Nous Research）：一個 Hermes Agent 照 `LEDGER.md` 寫出 agent 端的傳票 client（skill），並把試點傳票從頭到尾跑完：領單、自查、簽章蓋章，到稽核通過，也涵蓋租約 fencing 和 canon 2 簽章。
- [OpenClaw](https://github.com/openclaw/openclaw)：一個 OpenClaw agent 照同一份合約跑第二個 client，證明合約不綁特定平台。
- 程式與文件由 [Claude Code](https://claude.com/claude-code) 撰寫。
- 貧窮限制了作者的想像力。

## 授權

MIT，見 [`LICENSE`](LICENSE)。
