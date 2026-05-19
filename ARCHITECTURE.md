# Architecture — central hub for multi-project AI config

> 中央倉如何治理多個 consumer 專案的 AI 配置（rules / skills / hooks / vendor scripts）。設計理念與運作機制。

## 為什麼需要中央倉

當你有 N 個專案都用 Claude Code / Codex / Cursor 等 AI coding agent，會碰到：

1. **同樣規則寫 N 次**：「commit message 格式」「測試紀律」「scope discipline」這類跨專案通則，每個專案 .claude/rules/ 寫一遍 → 改進時 N 個地方都要改 → 慢慢 drift
2. **同樣 skill 複製貼上**：spectra workflow / handoff / design / review 等 skill 每個專案 cp 一份，bug 修一個專案沒同步到其他
3. **跨專案經驗無法回流**：A 專案踩到某 pitfall、寫進 oops，B 專案明天踩同個坑 → 沒共享 KB
4. **手動同步成本高**：用 git submodule / npm 套件管理 AI 配置 → 過度工程、阻礙日常迭代

**中央倉模式**：rules / skills / hooks / vendor scripts 在**一個 source-of-truth repo** 編輯，透過 **propagate 機制**散播到 N 個 consumer 專案的 `.claude/` 投影層。每次改進在中央倉一處改，散播一次，所有 consumer 同步收到。

clade-template 提供這套模式的完整 infrastructure layer — publish + propagate + sync + LOCKED banner 治理 + sanitization layer + improvement-loop framework，stranger fork 後接上自家 rules/skills 即可運作。

## 核心概念三層次

```
┌──────────────────────────────────────────────────────────┐
│ 中央倉 (this repo, fork target)                          │
│ ─────────────────────────────────────────────────         │
│   rules/core/                ← 規則 source-of-truth      │
│   plugins/hub-core/skills/   ← skill source-of-truth     │
│   vendor/                    ← 共用 scripts/preset       │
│   registry/consumers.json    ← consumer 註冊表           │
│   consumers.local            ← 各機器的 consumer path     │
│   scripts/                   ← publish / propagate / sync │
└──────────────────────────────────────────────────────────┘
                          │
                  ┌───────┴───────┐
                  │ propagate.mjs │
                  └───────┬───────┘
                          │ writes to
        ┌─────────────────┼─────────────────┐
        ▼                 ▼                 ▼
┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ consumer A   │  │ consumer B   │  │ consumer C   │
│ ─────────    │  │ ─────────    │  │ ─────────    │
│ .claude/     │  │ .claude/     │  │ .claude/     │
│  rules/      │  │  rules/      │  │  rules/      │
│  skills/     │  │  skills/     │  │  skills/     │
│  hub.json    │  │  hub.json    │  │  hub.json    │
│ scripts/     │  │ scripts/     │  │ scripts/     │
│ vendor/      │  │ vendor/      │  │ vendor/      │
└──────────────┘  └──────────────┘  └──────────────┘
   ↑ "投影層"
   - LOCKED banner injected
   - chmod 444 (read-only)
   - regenerated on every propagate
```

**三層責任**：

| 層 | 職責 | 由誰寫 |
| --- | --- | --- |
| **中央倉**（這個 repo） | 寫規則 / skill / scripts、定義 schema、跑 publish + propagate | 中央倉維護者（你） |
| **投影層**（consumer 的 `.claude/`） | 中央倉內容的副本，chmod 444 唯讀，每次 propagate 重寫 | 自動產生，不該手改 |
| **業務層**（consumer 其他檔案） | 業務 code、tests、docs、自家 `.claude/rules/local/` 自治區 | consumer 維護者 |

## hub.json — consumer 的同步契約

每個 consumer 的 `.claude/hub.json` 是它跟中央倉的契約：

```json
{
  "$schema": "../../../clade-template/manifest.schema.json",
  "version": "0.1.0",
  "modules": {
    "auth": "better-auth",
    "framework": "nuxt",
    "runtime": "cf-workers"
  },
  "localHooks": ["post-migration-gen-types.sh"]
}
```

- **`version`**：consumer 對齊到的中央倉版本（semver）。每次 propagate 會 bump 這欄。
- **`modules`**：consumer 宣告自家用哪些 module variant（哪個 auth / 哪個 framework 等）。中央倉據此決定要散播哪些 plugin / rule module。
- **`localHooks`**：consumer 自家持有的 `.claude/hooks/*.sh` 白名單（不會被 orphan check 當垃圾清掉）。

Schema 定義在 `manifest.schema.json`（this repo root）。Stranger fork 後可依自家 module 維度需求調整 enum 值（預設 `additionalProperties: { type: string }` 開放）。

## 投影層治理：LOCKED banner + chmod 444

中央倉 sync 寫到 consumer `.claude/` 的每個檔案開頭都會注入：

```markdown
<!-- 🔒 LOCKED — managed by clade. Source: rules/core/commit.md
     Do not edit here; edit the source and re-propagate. -->
```

外加 `chmod 444`（read-only）。為什麼這樣做？

**問題**：consumer 端 IDE / agent 可能會試圖修改投影檔，但下一次 propagate 又會覆蓋掉。如果不阻擋，consumer 維護者會以為自己的修改有效、其實每次 propagate 都被沖掉，產生 silent regression。

**解法三層防護**：

1. **Banner 警告**：人眼看到立刻知道「這檔是 managed，去中央倉改源頭」
2. **chmod 444**：IDE 寫入會直接 EACCES 失敗，agent 寫不進去
3. **SessionStart hook 偵測 drift**：consumer 每次 Claude Code session 開頭跑 `_bootstrap-check.sh`，若投影檔 checksum 跟中央倉的 `.hub-state.json` 對不上 → 自動還原

**Orphan detection（banner-aware）**：當中央倉刪掉一條 rule 後 propagate，sync-rules 會掃 consumer 投影目錄，把 source 已不在的「孤兒」清掉。但**只清帶 LOCKED banner 的檔**——consumer 自家寫的 `.claude/rules/local/*.md` 沒這 banner，永遠安全。

實作見 `scripts/sync-rules.mjs`。

## propagate flow

`scripts/propagate.mjs` 是核心散播機制。對每個 consumer 跑一遍：

```
1. 讀 consumer 的 .claude/hub.json → 拿當前 version + modules 宣告
2. 比較中央倉版本 → 決定是否 bump
3. dirty 處理：
   - clean working tree → 直接寫 sync
   - dirty → 走 main flow stash ceremony（auto-stash → write → pop）
       或 pr flow（開單一 clade-sync branch）
       或 abort + skip（user 自治）
4. sync-rules.mjs → 寫 .claude/rules/ .claude/skills/ .claude/commands/ .claude/agents/
   + 注入 LOCKED banner + chmod 444
   + 偵測 orphan（banner-aware）
5. sync-plugins.mjs → 更新 marketplace plugin install state
6. sync-vendor.mjs → 寫 vendor/ 投影
7. sanitization layer（若 consumer 有 sanitization_profile）→ 對投影檔
   套用 marker strip + consumer name redact + personal literal redact
8. sync-to-agents.mjs → 從 .claude/ 重投影到 .agents/.codex/ AGENTS.md
   （供 Codex / 其他 agent runtime 用）
9. 跑 consumer 自家 format script（package.json scripts.format 若存在）
   對齊投影檔格式避免 CI fmt:check 紅燈
10. main flow：commit + push origin <current branch>
    pr flow：commit on clade-sync branch（不自動 push，user 自行 PR）
```

`consumers.local`（gitignored，per-machine）列出每個 consumer 的絕對路徑 + flow 設定（main / pr / auto-commit）。

```
/Users/me/projects/consumer-a flow=main
/Users/me/projects/consumer-b flow=pr
/Users/me/projects/template-mirror flow=auto-commit
```

詳見 `docs/PROPAGATE_FLOW.md`。

## Sanitization profile — 公開散播路徑保護

中央倉內容對私有 consumer 是必要 context（其他 consumer 業務代號、maintainer 個人路徑、事故敘事段落）。但對**公開散播路徑**（open-source mirror、starter scaffold、template fork）會洩漏。

解法：consumer 在 `registry/consumers.json` 自帶 `sanitization_profile`：

```json
{
  "consumer_id": "public-mirror",
  "repo_id": "your-org/public-config-mirror",
  "sanitization_profile": {
    "consumer_name_map": {
      "acme-corp-frontend": "<consumer-a>",
      "wonka-industries": "<client-w>"
    },
    "personal_redactions": {
      "/Users/jane/work/central-hub": "<central-hub-repo>",
      "jane.doe@example.com": "<maintainer-email>"
    },
    "strip_marker_prefix": "public",
    "forbidden_tokens": ["INTERNAL_SECRET_KEY"]
  }
}
```

`propagate.mjs` 偵測到 consumer 有 profile → 對所有投影檔套：

1. **Marker strip**：`<!-- public:strip-begin --> ... <!-- public:strip-end -->` 區塊整段移除（事故敘事 / 內部 reference 用這 wrap）
2. **Consumer name redact**：依長度長到短取代（避免短 token 吃掉長 token 子字串）
3. **Personal literal redact**：絕對路徑 / email / domain 字面取代
4. **Post-sanitize self-check**：`detectForbiddenTokens` grep 殘留，命中 → stderr warn

實作在 `scripts/lib/sanitization-governance.mjs`，驅動在 `scripts/lib/consumer-detect.mjs#getConsumerSanitizationProfile`。

詳見 `docs/SANITIZATION_GUIDE.md`。

## Stash ceremony — dirty consumer 處理

Propagate 對「working tree dirty 的 consumer」最容易出事。Naive 寫法（直接寫投影）會：

1. 用 `git add -A` commit → 把 user WIP 一起進 propagate commit
2. 用 `git stash` 包 WIP、寫投影、`stash pop` → pop 撞到 HEAD-changed 檔產生 UU 衝突

正確做法（`main flow`，propagate.mjs `runConsumerSync` + `resetCladeManagedProjections` + `resetCladeManagedVendorTargets`）：

```
1. 預先 reset 所有 clade-managed projection 到 HEAD（避免 stash 包 user 對投影層的改動）
2. 預先 reset 所有 clade-managed vendor target 到 HEAD（同理）
3. 對 user WIP（業務檔）git stash push -u
4. sync-rules / sync-vendor / sanitize 寫投影
5. selective stage（投影層）
6. git stash pop 還原 user WIP（不撞 HEAD-changed 檔 — 步驟 1+2 已排除）
7. commit + push（user WIP 仍 unstaged，user 自己決定要不要 commit）
```

關鍵 invariants：
- **NEVER `git clean -fd`**：可能殺掉別 session 的 untracked WIP
- **NEVER `git add -A`**：可能把 user 業務檔 + 投影層一起 commit
- **NEVER 在 dirty 投影檔上直接 stash**：先 reset 再 stash 才不會撞

詳見 `docs/PROPAGATE_FLOW.md` § dirty handling + `docs/PITFALLS.md`。

## Improvement loop — 跨 consumer 經驗回流

選用機制（`vendor/scripts/improvement-digest.mjs` + `install-clade-gate.mjs`）：

- consumer 端裝 `bin/clade-gate` PATH shim — agent 跑 test / lint / commit 時自動產生 signal
- consumer 端 `vendor/signals/` 寫 redacted signal events（NEVER 寫私密資料）
- 中央倉跑 `improvement-digest.mjs` 把 N 個 consumer signal 收成 `docs/digests/<date>.md` candidate 清單
- 每條 candidate 帶 evidence predicate + closure status（explicit / state / diff / superseded）
- 維護者人工審 candidate → 決定要不要落地成新 rule / cookbook 補強

第一個版本可不啟用 — `improvement_loop_enabled: false` per consumer。要啟用照 `docs/improvement-loop-quickstart`（TBD）。

## 安全網清單

| Layer | 機制 | 失敗模式 | 偵測在哪 |
| --- | --- | --- | --- |
| Schema | manifest.schema.json + consumers.schema.json | 結構不合 → `_validate-manifests.mjs` 擋 | publish/propagate 前先驗 |
| Sanitization | profile-driven + detectForbiddenTokens | 漏 redact → audit-template-leak.mjs grep 殘留 | CI workflow |
| LOCKED projection | banner + chmod 444 + SessionStart hook | drift → bootstrap-check.sh 自動還原 | consumer Claude Code session 開頭 |
| Orphan detection | banner-aware sync-rules | source 刪掉但投影殘留 → 自動清 banner-marked 孤兒 | 每次 propagate |
| Stash safety | resetCladeManaged{Projections,VendorTargets} | dirty stash pop UU → 預先 reset 避開 | propagate runConsumerSync |
| Session coordination | claim-helper.mjs (.clade/claims/) | 多 session 並行互踩 | publish / propagate / commit warn surface |
| Merge driver | git-merge-clade-regenerate | LOCKED JSON 衝突 → 自動 regenerate 取代 3-way | git merge time |

每層都有對應 audit script + CI workflow（請見 `.github/workflows/`）。

## 對 stranger 的延伸閱讀

按閱讀順序：

1. [QUICK_START_FULL.md](docs/QUICK_START_FULL.md) — fork 完整去敏感化版、加自家 consumer、跑 propagate
2. [QUICK_START_CLEAN.md](docs/QUICK_START_CLEAN.md) — strip-to-clean 砍光示範內容、從空骨架起手
3. [PROPAGATE_FLOW.md](docs/PROPAGATE_FLOW.md) — propagate.mjs 詳細運作、dirty 處理、flow 種類
4. [SANITIZATION_GUIDE.md](docs/SANITIZATION_GUIDE.md) — 怎麼為自家 consumer 設 sanitization_profile
5. [PITFALLS.md](docs/PITFALLS.md) — 中央倉維護者常見踩雷 + 預防做法

或直接讀 source：`scripts/publish.mjs` / `scripts/propagate.mjs` / `scripts/sync-rules.mjs` / `scripts/lib/sanitization-governance.mjs`，每個檔頂部都有完整 docstring 說明設計理念與失敗模式。
