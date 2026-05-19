# Quick Start — 乾淨起手路徑

> 拿到 clade-template、砍掉所有示範 rules / skills，從空骨架開始寫自己的內容。**最快 30 分鐘**有第一條自家 rule 散播到 consumer。

如果你想保留我們散播的 39 條 rules + 23 個 skills 當示範參考，看 [QUICK_START_FULL.md](./QUICK_START_FULL.md)。

## 為什麼選 Clean 路徑

適合：

- 你的開發風格 / 規則跟 YuDefine clade 差異很大，示範內容對你而言是雜訊
- 你想要絕對乾淨的起點，避免無意間繼承我們的偏好
- 你已經有現成的 rules / skills，只是需要中央倉 infrastructure 把它們散播出去
- 你想自己一條一條 rule 寫，邊寫邊驗證每條的散播效果

不適合：

- 你還不確定要寫什麼規則 → 留著示範當參考更快上手（去看 [QUICK_START_FULL.md](./QUICK_START_FULL.md)）
- 你想學「business-grade rule 長什麼樣」→ 留著示範閱讀價值更高

## 0. 預備

```bash
node --version    # 需 >= 20
git --version
```

設計理念全圖見 [ARCHITECTURE.md](../ARCHITECTURE.md)。先讀「核心概念三層次」+「投影層治理」兩段足夠開始。

## 1. Clone + 跑 strip-to-clean

```bash
git clone https://github.com/YuDefine/clade-template
cd clade-template

# 跑 audit 確認 baseline 乾淨
pnpm audit:leak
# 預期：✓ audit-template-leak: 0 violations
```

先 dry-run 看會砍哪些檔：

```bash
node bin/strip-to-clean.mjs --dry-run
```

預期輸出：

```
strip-to-clean: wiping example content from /path/to/clade-template [dry-run]

Removing rules/core/ markdown files (keep README.md):
  ✘ rules/core/agent-routing.md (would remove file) [dry-run]
  ✘ rules/core/commit.md (would remove file) [dry-run]
  ...

Removing rules/modules/ (stack-specific):
  · rules/modules (already absent)

Removing plugins/hub-core/skills/ skill dirs:
  ✘ plugins/hub-core/skills/design (would remove dir) [dry-run]
  ✘ plugins/hub-core/skills/handoff (would remove dir) [dry-run]
  ...

Dry-run complete. Re-run without --dry-run to apply.
```

確認看起來合理，先 commit 一個 baseline，再實跑：

```bash
git add -A && git commit -m "snapshot before strip-to-clean"
node bin/strip-to-clean.mjs
```

`strip-to-clean.mjs` 預設要求 working tree 乾淨（讓你可以 git revert 後悔）。如果你已經改了什麼東西又想跳過 check：

```bash
node bin/strip-to-clean.mjs --force
```

> **被砍掉的內容**：`rules/core/*.md`（保留 README）、`rules/modules/`、`plugins/hub-core/skills/<each>/`
>
> **保留的內容**：`scripts/`（infrastructure）、`vendor/`、`registry/consumers.schema.json`、`manifest.schema.json`、`plugins/hub-core/.claude-plugin/plugin.json`、`test/`、`LICENSE`、`README.md`、`package.json`

### 後悔了想回到示範版

```bash
git reset --hard HEAD~1   # 回到 strip 前的 snapshot commit
```

或從 GitHub web 介面複製單一檔案。

## 2. 寫第一條自己的 rule

`rules/core/<topic>.md` 是中央倉的 rule source-of-truth。每條 rule 是一個 markdown 檔，帶 frontmatter 宣告載入條件。

### 最小 rule 範本

建檔 `rules/core/my-team-commit.md`：

```markdown
---
description: 我們團隊的 commit 規約—訊息開頭必加 ticket 編號 (例：ACME-123)，body 用條列描述變更
paths: ['**/*']
---

# Team Commit Convention

## Rule

所有 commit message 結構：

```
<TICKET-ID>: <one-line summary>

- bullet point 1
- bullet point 2
```

範例：

```
ACME-123: refactor user auth flow

- extract token validation to middleware
- migrate session store to Redis
```

## 違反 → 拒收

我們 CI 用 `commitlint` 擋格式不對的 commit。本地若想預檢，跑：

```bash
pnpm run commit:lint
```
```

### Frontmatter 欄位說明

- **`description`**（必填）：一句話描述這條 rule 在做什麼。Claude Code / Codex 等 agent 會根據這句決定是否載入。
- **`paths`**（選填）：glob 陣列。當 agent 觸碰到匹配的檔案才載入這條 rule（**conditional loading**，省 context window）。`['**/*']` 代表 always-load。
- **其他自訂欄位**：sync-rules.mjs 不會清掉，會原樣寫到 consumer 端。

> **重要**：sync-rules.mjs 在寫入 consumer 端時會在 frontmatter **之後**注入 LOCKED banner（frontmatter-aware），不會推走 paths。`paths` 仍有效。

### 驗證 rule 本地可讀

中央倉這層沒有 rule 載入機制（中央倉本身不是被 agent 讀的目標），所以「rule 寫對沒」這件事的驗證要散播到 consumer 後才能跑。下一步就會做。

## 3. 寫第一個自己的 skill

Skills 放在 `plugins/hub-core/skills/<skill-name>/SKILL.md`。每個 skill 一個 dir，可以放補充檔（template / reference / scripts）。

### Skill 目錄結構

```
plugins/hub-core/skills/my-team-incident/
├── SKILL.md           # 主檔，必有
├── references/        # 補充資料，選填
│   └── runbook.md
└── templates/         # 範本檔，選填
    └── incident-report.md
```

### 最小 SKILL.md 範本

建檔 `plugins/hub-core/skills/my-team-incident/SKILL.md`：

```markdown
---
name: my-team-incident
description: 處理 production incident—shutdown trace、寫 postmortem、通知 stakeholders。Use when 使用者說「incident」「outage」「production fire」。
license: MIT
metadata:
  author: acme-corp
  version: "1.0"
---

# /my-team-incident

引導使用者跑完 incident response 流程：偵測 → 緩解 → postmortem → 修補。

## Step 1 — 偵測 + 緩解

問使用者：

1. 服務名稱 + 出事的環境（prod / staging）
2. 起點時間（從 metric / log 抓）
3. 影響範圍（影響哪些 user、什麼功能）

緩解優先：能 rollback 就 rollback，不要邊修邊診斷。

## Step 2 — 寫 postmortem

用 `templates/incident-report.md` 起頭。必填欄位：

- Timeline（每個動作時間戳）
- Root cause（不是 surface symptom）
- Mitigation（當下怎麼緩解的）
- Follow-up（未來怎麼避免重複）

## Step 3 — 通知

postmortem draft 完，貼到 #incidents Slack channel，tag service owner + on-call。
```

### Skill 命名規約

- `name` 跟 dir 名稱一致（kebab-case）
- `description` **必須**包含 trigger context（"Use when X"），agent 用這段判斷是否觸發 skill
- 沒有 `description` trigger context 的 skill 永遠不會自動觸發，使用者必須打 `/<skill-name>` 才會跑

## 4. 第一次 publish + propagate

前提：`registry/consumers.json` 已建好（schema 在 `registry/consumers.schema.json`）。最小版本：

```json
{
  "$schema": "./consumers.schema.json",
  "schema_version": "1",
  "consumers": [
    {
      "consumer_id": "acme-frontend",
      "repo_id": "acme-corp/frontend",
      "role": "consumer",
      "projection_paths": {
        "rules": ".claude/rules",
        "skills": ".claude/skills",
        "commands": ".claude/commands"
      },
      "standard_completeness_columns": ["my-team-commit"]
    }
  ]
}
```

`consumers.local`（per-machine、gitignored）：

```
/Users/jane/projects/acme-frontend  flow=main
```

預備 consumer 端 `.claude/hub.json`：

```bash
mkdir -p /Users/jane/projects/acme-frontend/.claude
cat > /Users/jane/projects/acme-frontend/.claude/hub.json <<'EOF'
{
  "$schema": "../../clade-template/manifest.schema.json",
  "version": "0.0.0",
  "modules": {}
}
EOF
```

### Publish

```bash
pnpm publish:patch
```

預期：bump version + git commit + tag。提示「下一步：git push && git push --tags」。

> `marketplace.json` 在 strip-to-clean 後仍會保留（它在 `.claude-plugin/`，不被 strip-to-clean 砍）。但記得改 `name` / `owner` / `description` 成自己的。詳見 [QUICK_START_FULL § 3](./QUICK_START_FULL.md)。

### Propagate

```bash
pnpm propagate:dry   # 先看會做什麼
pnpm propagate       # 實跑
```

進去 consumer 驗證：

```bash
cd /Users/jane/projects/acme-frontend
ls .claude/rules/
# 預期看到 my-team-commit.md

head -5 .claude/rules/my-team-commit.md
# 預期前幾行：
#   ---
#   <!-- 🔒 LOCKED — managed by clade ...
#   description: ...

ls .claude/skills/
# 預期看到 my-team-incident/
```

成功。

## 5. 後續維護模式

每次想改規則 / skill：

1. 進中央倉、改源檔（`rules/core/*.md` 或 `plugins/hub-core/skills/*/SKILL.md`）
2. （選）跑 `pnpm validate:manifest` + `pnpm audit:leak` + `pnpm test`
3. `pnpm publish:patch`（或 `:minor` / `:major`）
4. `git push && git push --tags`
5. `pnpm propagate`

`pnpm propagate` 對 dirty consumer 的處理見 [QUICK_START_FULL.md](./QUICK_START_FULL.md) § 常見問題 Q1。

### 加新 consumer

1. consumer 端建 `.claude/hub.json` 最小版本（同 § 4）
2. `registry/consumers.json` 加一筆 entry
3. `consumers.local` 加一行絕對路徑
4. `pnpm propagate`

### 移除 consumer

1. 從 `consumers.local` 刪掉那行
2. 從 `registry/consumers.json` 刪掉 entry
3. 不需 propagate——下次 propagate 不會再寫到那個 consumer
4. consumer 端的 `.claude/` 投影檔仍存在；要清掉用 `rm -rf <consumer>/.claude/`（投影層全部 LOCKED banner + chmod 444，但 `rm` 不受 444 影響）

## 6. 之後想參考重型範例怎麼辦

clade-template 上游 repo 保留所有示範內容。隨時可以對照：

### 線上看單一檔案

```
https://github.com/YuDefine/clade-template/blob/main/rules/core/<rule-name>.md
https://github.com/YuDefine/clade-template/blob/main/plugins/hub-core/skills/<skill-name>/SKILL.md
```

### 本地把單一檔案拉回來

如果你的 fork 還連著上游：

```bash
# 加 upstream remote（如果還沒）
git remote add upstream https://github.com/YuDefine/clade-template.git
git fetch upstream

# 把單一檔案從 upstream main 拉回來
git checkout upstream/main -- rules/core/commit.md
# 或拉整個 skill dir
git checkout upstream/main -- plugins/hub-core/skills/handoff/
```

拉回來後**先 review**（可能含我們的偏好、業務代號等）再決定要不要進你的 main branch。

### 整批拉回示範

```bash
git checkout upstream/main -- rules/core/ plugins/hub-core/skills/
# 跑 audit 看有沒有殘留 token
pnpm audit:leak
```

audit 紅燈代表你需要對拉回的內容做 sanitization（手動編輯改成你的業務代號）。

## 7. 後續閱讀

- [ARCHITECTURE.md](../ARCHITECTURE.md)：投影層治理、orphan detection、stash ceremony、improvement-loop
- [QUICK_START_FULL.md](./QUICK_START_FULL.md) § 常見問題：dirty consumer / PR flow / rollback 等實務問題
- `scripts/sync-rules.mjs` 頂部 docstring：sync 邏輯（banner 怎麼注入、orphan 怎麼偵測、conditional load 怎麼支援）
- `scripts/lib/sanitization-governance.mjs`：如果你的中央倉之後要散播到公開 mirror，這層怎麼用

## 常見問題

### Q1: 我的 rule frontmatter `paths` 寫了，但 consumer 端 agent 沒按條件載入

兩個可能：

1. agent runtime 不支援 `paths` 條件載入。Claude Code 支援；其他 runtime 可能會把所有 `.claude/rules/*.md` 都當 always-load。
2. sync-rules.mjs 注入 banner 的方式破壞了 frontmatter parser。**v1.3.46+ 已修為 frontmatter-aware**（banner 注在 `---` 之後）。如果你看到 frontmatter 被推走變成檔案內容，回 issue。

### Q2: skill 的 `description` 該寫多長？

200–400 字最佳。要包含：

- skill 做什麼（一句話）
- Trigger context（"Use when X, Y, Z"——agent 用這段比對 user input）
- 反例（"NOT for A, B"——避免誤觸發）

太短 → agent 不會觸發；太長 → 浪費 prefix context。看 `plugins/hub-core/skills/handoff/SKILL.md` 的 description 範例。

### Q3: 我要寫的 rule 跟示範裡某條很像，能不能拉示範回來改？

可以。看 § 6「之後想參考重型範例怎麼辦」。注意拉回來後跑 `pnpm audit:leak` 確保沒有殘留 token。

### Q4: strip 後 `pnpm test` 還會過嗎？

會。`test/` 內現有的 `sanitization-governance.test.mjs` 測試的是 lib，不依賴 rules / skills 內容。strip 後跑 `pnpm test` 應全綠。

### Q5: 我想加自家專屬的 strip 邏輯

直接編輯 `bin/strip-to-clean.mjs`。整個檔案是純 node fs 操作，沒有外部依賴，加 dir / 加 file 規則都簡單。

## 下一步

把第一條 rule + 第一個 skill 散播成功後，建議：

1. 對你的每個現有專案各加一條 `consumer_id` entry，跑 `pnpm propagate`
2. 把你既有的 ad-hoc rule（散在各 repo `.claude/rules/local/*.md` 的私規）逐條搬進中央倉
3. 讀 [ARCHITECTURE.md](../ARCHITECTURE.md) 的 § Sanitization profile 段——當你要對外公開 mirror 時會用到
