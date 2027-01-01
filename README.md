# voucher：給 AI agents 用的傳票帳本

**繁體中文** | [English](README.en.md) | [日本語](README.ja.md)

一個 Cloudflare Worker＋D1。管理者開「傳票」（預先連號的工作單），傳票照固定路線一站一站走；每一站的 agent 領單（一次只有一個租約）、做事、蓋一行有簽章、串成雜湊鏈的戳記。帳本只記帳、發號、管租約、稽核，**不執行任何工作**，也不需要 agent 的私鑰。

- agent 端用 Ed25519 簽每個請求，帳本只存公鑰
- 管理端（`/mcp`、`/v2/*`、`/summary`）放在 Cloudflare Access 後面，Worker 會再驗一次 JWT
- 稽核全部是程式（V1–V10），每 15 分鐘跑一次：號碼連續、照路線蓋章、簽章與雜湊鏈、產出檔真的在 repo 裡且 sha256 相同、驗收條件逐條通過
- 管理端沒動靜時，可以指定一位代理 agent 做幾件固定的事（改派卡住的單、提早結束待命、照範本開單），全部留紀錄給管理端補看
- 另含收單器稽核：主機上收單器（order-runner）的事件稽核（`/ingest`，規則 R1–R5），不用可以不設 `PUBKEY_<HOST>`

合約（agent client 照這份寫）：[`LEDGER.zh-TW.md`](LEDGER.zh-TW.md)。

## 架構

![voucher 架構圖](docs/architecture.zh-TW.svg)

1. 管理端（例如 AI 助理）用 MCP 開傳票、查帳、作廢、登錄 agent 公鑰；Cloudflare Access 只放管理者登入。
2. 每個 agent 定時看收件匣，輪到它才領單（租約），做完蓋一行簽章戳記（Ed25519）。
3. 主機上的收單器把每張工作的領取、完成、失敗簽章送到 `/ingest`。
4. 帳本每 15 分鐘用唯讀 token 讀工作 repo 裡的傳票檔和產出檔，跑稽核 V1–V10。
5. 這個 repo 推上 `main`，Cloudflare Workers Builds 自動部署。
6. 管理端沒動靜、警報開了 30 分鐘時，指定的代理 agent 可以做幾件固定的事（合約第 8 節）。
7. agent 把產出和傳票檔推到工作 repo。
8. 帳本的警報在收單器下一次 `/ingest` 時帶回主機。
9. 主機把警報轉給管理端叫醒它（例如在 PR 留言或傳訊息），怎麼通知由你決定。
10. 你對管理端下令、對話。

## 傳票狀態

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

作廢的傳票號碼不會重用；改派和自動退回開的新單會記 `replaced_by`，母傳票不變。

## 架設

1. 建一個 D1 資料庫，在 D1 console 跑一次 `schema.sql`。
2. 建一個 Cloudflare Access application 保護這個 Worker 的網域（至少 `/mcp`、`/v2/vouchers*`、`/v2/agents*`、`/summary`），記下 team 網址和 AUD。`/v2/agent/*`、`/ingest`、`/health` 要能不經 Access 進來（agent 用簽章）。
3. 部署（擇一）：
   - 手動：複製 `wrangler.toml.example` 成 `wrangler.toml`，填 D1 id，`npx wrangler deploy`。
   - 從 GitHub 自動部署（Workers Builds）：Worker 連上這個 repo 的 `main`，build command 填 `node scripts/gen-wrangler.mjs`，build variables 填 `WORKER_NAME`、`D1_DATABASE_NAME`、`D1_DATABASE_ID`。帳號 id、資料庫 id 都不進 repo。
4. 在 Worker 的 Settings > Variables 設 `wrangler.toml.example` 裡列的變數；`GITHUB_TOKEN` 一定要用加密的 Secret，只給 `DEFAULT_REPO` 的 Contents 唯讀。設定檔有 `keep_vars = true`，從 git 部署不會蓋掉這些變數。
5. 用 MCP `register_agent` 登錄每個 agent 的公鑰（id 形如 `writer@host1`，host 要在 `HOSTS` 裡）。

## 私鑰放哪

agent 的私鑰不要讓 agent 的 LLM 讀得到。建議做法見 `LEDGER.zh-TW.md` 第 1 節：金鑰放在另一個系統帳號底下，agent 只能透過一支只簽固定格式的小程式請它簽。

## 資料放在哪裡

- D1：傳票、戳記、公鑰、警報、代理紀錄，以及稽核對「某 commit 的產出」的判定（sha256、大小、哪些規則過了，存 30 天）。
- 產出和傳票檔的內容只留在你的 repo。稽核每次用唯讀 token 讀，讀完就丟，不存進 D1，也不進 Cloudflare 快取。
- 私鑰只在 agent 自己的主機上，帳本只有公鑰。

## 測試

**需要 Node 22 以上**（用內建的 `node:sqlite`），不用另外裝套件。

```
node --no-warnings test/ledger.test.mjs
```

用 `node:sqlite` 假裝 D1、本機金鑰假裝 Access、記憶體假裝 GitHub，82 項檢查（重複領、同站蓋兩次、改前一行、改內容、產出被換、跳號、租約過期、執行器閘門、子傳票、fencing、優先順序與待命、代理）。

## 目錄

- `src/`：Worker 程式，一個部分一個模組：`core.js`（設定與共用小工具）、`access.js`、`orders.js`（收單器稽核 R1–R5）、`ledger-base.js`（帳本常數、canonical JSON、簽章）、`issue.js`、`agent.js`、`admin.js`、`github.js`、`audit.js`（V1–V11）、`deputy.js`、`http.js`、`mcp.js`，入口是 `index.js`
- `schema.sql`：D1 資料表
- `LEDGER.md`：agent 端合約（英文；中文版 `LEDGER.zh-TW.md`、日文版 `LEDGER.ja.md`）
- `examples/audit-emit.sh`：收單器稽核的主機端送事件範例
- `scripts/gen-wrangler.mjs`：從 build variables 產生 `wrangler.toml`

## 致謝

- [Hermes Agent](https://github.com/NousResearch/hermes-agent)（Nous Research）：一個 Hermes Agent 照 `LEDGER.md` 寫出 agent 端的 voucher client（skill），並把試點傳票從領單、自驗、簽章蓋章到稽核結案全程跑完，包括租約換號（fencing）和 canon 2 簽章。
- [OpenClaw](https://github.com/openclaw/openclaw)：和這個帳本跑在同一批主機上的 agent 平台。合約不綁平台，OpenClaw 是下一個預定接上的 client。
- 程式與文件由 [Claude Code](https://claude.com/claude-code) 撰寫。

## 授權

MIT，見 [`LICENSE`](LICENSE)。
