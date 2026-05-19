# Quick Start — 重型範本路徑

> 拿到 clade-template、保留我們散播的 39 條 rules + 23 個 skills 當示範，加入自家 consumer，跑 propagate。**最快 15 分鐘**從 zero 到第一次成功散播。

如果你想砍掉示範內容、從空骨架開始寫自己的 rules，看 [QUICK_START_CLEAN.md](./QUICK_START_CLEAN.md)。

## 適合誰

- 你已經有 2 個以上 AI-coding 專案（用 Claude Code / Codex / Cursor），手動同步配置吃不消
- 你想參考一套已經在 production 跑過的 rules / skills 當基線，再依自家需求增刪
- 你不介意先看完 39 條 rules + 23 個 skills 後再決定哪些要保留

## 0. 預備

### 環境檢查

```bash
node --version    # 需 >= 20
git --version     # 任何版本都行
pnpm --version    # 可選；clade-template 用 node --test，不依賴 pnpm
```

### 名詞速覽

- **中央倉**（this repo）：rules / skills / scripts 的 source-of-truth
- **consumer**：被散播的目標專案（你自己的 N 個 repo）
- **propagate**：把中央倉內容寫到 consumer `.claude/` 投影層
- **投影層**：consumer 端的 `.claude/rules/` / `.claude/skills/` 等副本，帶 LOCKED banner + chmod 444

設計理念全圖見 [ARCHITECTURE.md](../ARCHITECTURE.md)。

## 1. Clone + 環境準備

```bash
git clone https://github.com/YuDefine/clade-template
cd clade-template

# 跑單元測試確認環境 OK
pnpm test
# 或：node --test test/

# 跑 audit 確認沒有 sanitization 殘留（應為 0 violations）
pnpm audit:leak
```

預期輸出：

```
✓ audit-template-leak: 0 violations (N files scanned)
```

如果這步紅燈，**先停下**——代表你拿到的版本有問題，重新 clone。

## 2. 把這個 clone fork 成你自己的中央倉

clade-template 是公開 OSS 範本，不是你的中央倉。你要 fork 後當自家中央倉用：

### 選項 A：GitHub fork

1. 在 GitHub UI 按 `Fork` → 你自己的 org/account
2. 改 `package.json` 的 `repository.url` 指向你的 fork
3. 改 `LICENSE` 的 copyright holder 為你自己（或保留 YuDefine，看你的策略）

### 選項 B：本地另起 repo

```bash
rm -rf .git
git init
git add .
git commit -m "init: bootstrap from clade-template"
git remote add origin git@github.com:your-org/your-central-hub.git
git push -u origin main
```

之後所有 `git push` 都推到你自家中央倉，不是 clade-template upstream。

## 3. 改 `registry/consumers.json` 加你自家 consumer

`registry/consumers.json` 是中央倉的 consumer 註冊表。schema 在 `registry/consumers.schema.json`。

**最小可運作的範例**：建一個叫 `acme-frontend` 的 consumer。

建檔（如果還沒有的話）：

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
      "standard_completeness_columns": ["commit", "handoff", "scope-discipline"]
    }
  ]
}
```

欄位說明：

- `consumer_id`：中央倉內部識別字（`^[a-zA-Z0-9_-]+$`）
- `repo_id`：GitHub `<owner>/<repo>` 形式，僅供 audit / digest 顯示用，不會去打網路
- `role`：`source-of-truth`（central hub 本身）或 `consumer`（被散播的專案）
- `projection_paths`：consumer 端投影目錄相對路徑，**幾乎都用預設值**
- `standard_completeness_columns`：要追蹤這個 consumer 對哪些 rule 標準的完善度（純文字 audit 用，不影響散播）

驗證 schema 沒寫錯：

```bash
pnpm validate:manifest
```

> `pnpm validate:manifest` 會檢查 `.claude-plugin/marketplace.json` + 每個 `plugins/<plugin>/.claude-plugin/plugin.json`。v0.1.0 已包含 hub-core 範例，預設應該綠燈。Fork 後你要把 `marketplace.json` 內 `name` / `owner` / `description` 改成自己的，並依需要 add/remove `plugins[]` entries。

## 4. 建 `consumers.local`（per-machine consumer 路徑表）

`consumers.local` **不進 git**（已在 `.gitignore`）。每台維護機器各自一份，列出本機每個 consumer 的絕對路徑：

```
# consumers.local — per-machine consumer paths

/Users/jane/projects/acme-frontend                   flow=main
/Users/jane/projects/wonka-industries-app            flow=pr
/Users/jane/projects/internal-tools                  flow=auto-commit
```

格式：

- 每行一個 consumer
- 第一欄：consumer 在你本機的絕對路徑
- 可選 `flow=` 參數：
  - `main`（預設）：散播後直接 commit + push 到 consumer 當前 branch
  - `pr`：散播到 `clade-sync` branch，consumer 維護者自己開 PR review
  - `auto-commit`：給 starter template / read-only consumer，沒有 user WIP

> **預備 consumer 目錄**：consumer 端要有 `.claude/hub.json` 才會被 propagate 認得。手動建一個最小版本：
>
> ```bash
> mkdir -p /Users/jane/projects/acme-frontend/.claude
> cat > /Users/jane/projects/acme-frontend/.claude/hub.json <<'EOF'
> {
>   "$schema": "../../clade-template/manifest.schema.json",
>   "version": "0.0.0",
>   "modules": {}
> }
> EOF
> ```
>
> `version: "0.0.0"` 表示「還沒對齊」，第一次 propagate 會 bump 到中央倉當前版本。

## 5. 第一次 propagate

### 先 dry-run 看會做什麼

```bash
pnpm propagate:dry
```

預期輸出（簡化版）：

```
Central version: v0.1.0
Consumers: 3

[acme-frontend] /Users/jane/projects/acme-frontend
  flow=main, dirty=clean
  → would bump 0.0.0 → 0.1.0
  → would write .claude/rules/ (39 files)
  → would write .claude/skills/ (23 dirs)
  → would commit + push origin main

[wonka-industries-app] ...
```

確認看起來合理，再實跑：

### 實跑

```bash
pnpm propagate
```

第一次跑會：

1. 對每個 consumer 寫 `.claude/hub.json` 版本 bump
2. 寫 `.claude/rules/<all-rules>.md` + LOCKED banner + chmod 444
3. 寫 `.claude/skills/<all-skills>/SKILL.md`
4. 寫 `.claude/commands/`、`scripts/`、`vendor/` 等投影
5. main flow：consumer 端 `git add -A && git commit && git push`
6. pr flow：切到 `clade-sync` branch、commit、印 PR 提示

如果中間哪個 consumer fail，看 stderr 訊息——常見原因見 § 常見問題。

## 6. 驗證 consumer 端收到投影

進去其中一個 consumer 看：

```bash
cd /Users/jane/projects/acme-frontend

# 投影檔應該存在 + 帶 LOCKED banner + 唯讀
ls -la .claude/rules/
head -5 .claude/rules/commit.md
# 預期前 2 行：
#   <!-- 🔒 LOCKED — managed by clade ...
#   ---

# 嘗試改投影檔（會失敗，這是預期行為）
echo "test" >> .claude/rules/commit.md
# 預期：zsh: permission denied (chmod 444 擋下)
```

如果這幾項都符合預期，第一次散播成功。

## 7. 改一條 rule → publish patch → propagate → 看 consumer 更新

這是中央倉日常迭代的最小迴圈。

### 7-1. 改源檔

```bash
cd <your-central-hub>
$EDITOR rules/core/commit.md
# ... 加一句 "新增 step: 跑 lint 前先 git status"
```

### 7-2. publish

```bash
pnpm publish:patch
```

這會：

1. 讀當前版本（`.claude-plugin/marketplace.json` `metadata.version`）
2. bump patch（例：`0.1.0` → `0.1.1`）
3. 同步寫到 `plugins/*/plugin.json`
4. `git add -A && git commit -m "🧹 chore: 發布 v0.1.1" && git tag v0.1.1`
5. **不**自動 push——確認後 `git push && git push --tags`

### 7-3. 散播

```bash
pnpm propagate
```

每個 consumer 收到：

- `.claude/hub.json` `version` bump 到 `0.1.1`
- `.claude/rules/commit.md` 內容更新（新句子寫進去）

### 7-4. 驗證

```bash
cd /Users/jane/projects/acme-frontend
git log -1 --oneline
# 預期：「chore: clade sync v0.1.1」之類
grep "step: 跑 lint" .claude/rules/commit.md
# 預期：能找到新加的句子
```

成功。

## 8. 後續閱讀

- [ARCHITECTURE.md](../ARCHITECTURE.md)：投影層治理、orphan detection、stash ceremony、improvement-loop 設計理念
- [QUICK_START_CLEAN.md](./QUICK_START_CLEAN.md)：如果重型範例對你而言雜訊太多，怎麼砍光重來
- 直接讀 source：
  - `scripts/propagate.mjs` 頂部 docstring 列了所有 flow 與 flag
  - `scripts/sync-rules.mjs` 頂部 docstring 列了投影邏輯
  - `scripts/lib/sanitization-governance.mjs` 列了公開散播的 redaction 機制

## 常見問題

### Q1: `propagate` 對某 consumer 紅燈說 "working tree dirty"

預設行為（v0.3.16+）：dirty consumer 仍會散播投影，但**不 commit、不 push**。你會看到結尾顯示 `bumped-local=N`。

進到 consumer 後：

```bash
cd /Users/jane/projects/acme-frontend
git status
# 預期：staged 區是 .claude/hub.json + 投影層更新；unstaged 區是 user WIP
```

要 commit 自家業務檔之前，**必先**：

```bash
git reset HEAD                          # 撤掉 propagate 的 staging
git add <your-business-file-1> <...>   # selective add，禁止 git add -A
git commit -m "your message"
```

**為什麼**：若直接 `git add <business-file> && git commit`，雖然只 stage 業務檔，但若 commit 過程中又跑 hook stage 全部，會把投影層一起 commit 上去。

### Q2: `audit:leak` 紅燈

代表你的 fork 裡某檔案漏掉 sanitization。`bin/audit-template-leak.mjs` 會列出哪個檔哪個 token：

```
✗ audit-template-leak: 2 files contain forbidden tokens
  rules/core/some-rule.md: forbidden-token-A
  plugins/hub-core/skills/foo/SKILL.md: forbidden-token-B
```

最常見原因：從別處複製內容貼進來忘了過 sanitization。修法：

1. 手動編輯該檔，把 token 換成 neutral fixture（`acme-corp` / `wonka-industries` / `<consumer-a>` 等）
2. 如果你不在 OSS 公開散播路徑，這個 audit 對你不適用——可以從 `package.json` 的 `scripts.audit:leak` 移掉，或改寫 `FORBIDDEN_PATTERNS` 清單

### Q3: propagate 對某 consumer 紅燈說 ".claude/hub.json not found"

代表那個 consumer 還沒接過中央倉。看 § 4 結尾的「預備 consumer 目錄」段，手動建最小 `.claude/hub.json`。

### Q4: 我的 consumer 是 monorepo 子目錄怎麼辦？

`consumers.local` 寫子目錄的絕對路徑：

```
/Users/jane/projects/monorepo/packages/web-app   flow=main
```

注意：子目錄的 `.claude/` 在子目錄下，但 `git` 操作會在整個 monorepo root 跑。propagate 內部會用 `git -C <consumerPath>` 把命令鎖在子目錄範圍——大多時候運作正常，但如果你的 consumer 用 git worktree / submodule 等特殊結構，可能要看 `scripts/lib/consumer-detect.mjs` 怎麼解析路徑。

### Q5: PR flow 怎麼用

`flow=pr` 適合「consumer 維護者不是你本人、要走 review 才能合進 main」的情境。

第一次 propagate：

```bash
pnpm propagate
# 對 flow=pr 的 consumer 會：
#   - checkout clade-sync branch（不存在就從 main 切）
#   - 寫投影 + commit
#   - 切回原 branch
#   - 印 "git push --force-with-lease origin clade-sync" 提示
```

維護者操作：

```bash
cd /Users/jane/projects/wonka-industries-app
git push --force-with-lease origin clade-sync
gh pr create --title "clade sync v0.1.1" --base main --head clade-sync
# 或在 GitHub UI 開 PR
```

後續每次 propagate 都重用同一條 `clade-sync` branch，PR 維持單一 thread，review 紀錄集中。

### Q6: 我想對特定 consumer 暫停 propagate

兩個方法：

1. 從 `consumers.local` 註解掉那一行（最簡單）：

   ```
   # /Users/jane/projects/wonka-industries-app   flow=main   # paused 2026-05-19
   /Users/jane/projects/acme-frontend            flow=main
   ```

2. 跑 propagate 時傳 `--only <consumer-id>`（如果 propagate.mjs 支援；見 `node scripts/propagate.mjs --help`）

### Q7: 改完後想 rollback

中央倉 rollback：

```bash
cd <your-central-hub>
git revert HEAD          # 撤掉 publish commit
git tag -d v0.1.1        # 刪 tag
git push origin :refs/tags/v0.1.1   # 刪遠端 tag（小心，這是 destructive）
pnpm publish:patch       # 重新 publish（會跳到 v0.1.2）
pnpm propagate           # 散播新版到 consumer
```

不建議用 `git reset --hard` rollback——`publish.mjs` 已 commit + tagged，hard reset 會讓 tag 跟 branch 對不上。

## 下一步

把這套跑通後，建議閱讀順序：

1. [ARCHITECTURE.md](../ARCHITECTURE.md) — 理解為什麼這樣設計（投影層治理、stash ceremony、sanitization 多層防護）
2. `scripts/propagate.mjs` 頂部 docstring — 所有 flag 與 dirty 處理路徑
3. `rules/core/` 內任意 rule — 看 frontmatter 結構，準備寫自己的 rule
4. `plugins/hub-core/skills/<skill>/SKILL.md` 任挑一個 — 看 skill frontmatter + content 結構
