# Propagate flow — `scripts/propagate.mjs` 內部機制

> 中央倉維護者要 debug propagate 撞牆時的權威參考。涵蓋三種 flow、dirty consumer 處理、reset / stash / sanitize / plugin sync 七層流程、典型失敗模式與診斷路徑。

讀本文前建議先看 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) 拿到高階概念。本文只談 `propagate.mjs` 怎麼跑。

---

## 0. 高階流程圖

```
┌──────────────────────────────────────────────────────────────────┐
│ node scripts/propagate.mjs [--dry-run|--no-stash|--mix-dirty|…]  │
└────────────────────────┬─────────────────────────────────────────┘
                         │
                         ▼
              preflightWorktree (refuse non-main worktree)
                         │
                         ▼
              readCentralVersion() ← .claude-plugin/marketplace.json
                         │
                         ▼
              readConsumersLocal() ← consumers.local
                         │
                         ▼
              for each consumer ─┐
                                 ▼
                         propagateOne(consumer)
                         ├─ scan active claims (warn)
                         ├─ check docs/FIXTURES.md (warn)
                         ├─ audit vendored workflow checkout (hard-fail)
                         ├─ parse hub.json (fail on JSON error)
                         └─ runCommitFlow(flow)
                                  │
              ┌───────────────────┼───────────────────┐
              ▼                   ▼                   ▼
       propagateMainFlow  propagateAutoCommitFlow  propagatePrFlow
              │                   │                   │
              └───────────────────┼───────────────────┘
                                  ▼
                         runConsumerSync(cwd)
                         ├─ patchHubScripts
                         ├─ sync-rules.mjs
                         ├─ sync-vendor.mjs --force
                         ├─ ensureCladeRegenerateDriver
                         ├─ runConsumerSanitization (if profile)
                         ├─ sync-to-agents.mjs
                         ├─ migrateRenamedVendorPaths
                         └─ runConsumerFormat (pnpm run format)
                                  │
                                  ▼
                         stage + commit + push
                                  │
                                  ▼
                         runPluginSync (claude plugin update/install)
                                  │
                                  ▼
                         (next consumer or summary)
                                  │
                                  ▼
              audit sweeps:
              ├─ auditNoLegacyVendorPaths
              ├─ handleStaleStashes
              ├─ auditMcpCodebaseMemory
              ├─ checkDigestCadence
              ├─ auditLocalRuleOverrides
              ├─ auditBusinessActivityDrift
              └─ auditCladeLocalSkillSymlinks
```

---

## 1. CLI flags 對照

| Flag | 行為 | 何時用 |
| --- | --- | --- |
| _(無)_ | 對 `consumers.local` 列的每個 consumer 跑完整 sync | 常規散播 |
| `--dry-run` | 模擬所有寫入、不動 working tree、不 commit、不 push | 重大改動前先看會發生什麼 |
| `--no-push` | commit 但不 push 到 origin | 驗證 commit 內容、debug |
| `--no-stash` | dirty consumer 直接 skip（舊行為） | 不想自動處理 dirty |
| `--mix-dirty` | dirty consumer 不 stash、寫投影到 dirty WT，不 stage 不 commit 不 push | user 等等本來就要 `/commit`，希望 clade 投影跟自家 WIP 混在 unstaged 一起 commit |
| `--keep-stale-stashes` | 不自動 prune 過期 `clade-propagate-*` stash | 想自己手動 review stash 內容 |
| `--branch <name>` | `flow=pr` 用的自訂 branch 名稱（預設 `clade-sync`） | 多條 PR thread 並存（少見） |
| `--skip-plugins` | 跳過 `claude plugin update`，只散播投影層 | plugin CLI 環境壞掉、debug |
| `--audit-only` | 不寫不 commit，只列每個 consumer 的 plugin drift + orphan | 散播前先評估影響範圍 |
| `--uninstall-orphans` | 偵測到 orphan plugin 主動 uninstall（預設只 warn） | manifest.modules 改過後清理 |

互斥：`--no-stash` 與 `--mix-dirty` 不能同時帶（一個 skip、一個 write-into-dirty）。

---

## 2. Worktree preflight

`preflightWorktree`（`scripts/propagate.mjs:131`）拒絕從非 main worktree 跑。理由：

- propagate 寫 plumbing（`hub.json` / `.hub-state.json` / `marketplace.json`）
- 多 worktree 同時寫會讓檔案 watcher / IDE indexer 看到不一致狀態
- 失敗訊息會直接列出 git-dir 路徑，提示 `cd` 回 main worktree

要在多 worktree 同時開發 clade 自己（例如平行測 vendor script 與 rule），改動完 `merge-back` 到 main 後再從 main 跑 propagate。

---

## 3. 三種 flow

`consumers.local` 一行一個 consumer，可選 `flow=...` 後綴：

```
/Users/jane/work/acme-frontend                # 預設 flow=main
/Users/jane/work/wonka-platform flow=pr
/Users/jane/work/template-mirror flow=auto-commit
```

`parseConsumerLine`（`scripts/propagate.mjs:759`）認三種 flow。其他值會被當 main。

### 3.1 `flow=main`（預設）— 直接 push current branch

**何時用**：你維護的、信任 clade 直接 commit + push 到 main 的 consumer。

**Clean working tree**：

1. 寫 `hub.json` 升版（如需）
2. 跑 `runConsumerSync`
3. `git add -A`
4. 檢查 `git diff --cached --shortstat` — 0 staged 就 skip commit
5. `git commit -m "🧹 chore: 升級 clade 至 v<X>"`
6. `git push origin <current-branch>`

**Dirty working tree**：走 local-only 變形（詳見 § 4）— 寫投影 + stage、不 commit、不 push、user WIP 用 stash 保護後 pop 回 unstaged。

關鍵：current branch 不一定是 `main`。如果是 feature branch，propagate 會 push 到那條 feature branch — 不會自動切回 main。這是 PITFALL（見 [`./PITFALLS.md`](./PITFALLS.md)）。

### 3.2 `flow=pr`（GitHub Flow）— 開單一 `clade-sync` PR

**何時用**：團隊維護的 consumer，clade 變更要過 PR review。

流程（`propagatePrFlow`，`scripts/propagate.mjs:1576`）：

1. dirty 必先 `maybeStash`（PR flow 不容忍 dirty checkout）
2. 記下進來時的 branch 當 base（散播完切回去）
3. 拒絕已在 `clade-sync` branch 上（user 自己跑 propagate 在 PR branch = 意圖不明）
4. `clade-sync` 已存在 → `checkout` 後 `reset --hard base`（丟舊 bump commit，內容已過時）
5. 不存在 → `checkout -b clade-sync base`
6. 寫 `hub.json` + `runConsumerSync` + `git add -A` + commit
7. 切回 base branch
8. 不自動 push — 印「請 `git push --force-with-lease + open/refresh PR`」訊息
9. Pop user WIP（在 base 上才能正確還原）

設計重點：同一條 `clade-sync` branch 重複 force-push 升版，review history 集中在一條 PR thread。

### 3.3 `flow=auto-commit` — 無人值守自動 commit + push

**何時用**：純投影 repo（template mirror、starter scaffold 鏡像），預期 working tree 完全 clean 或 user WIP 跟 clade-managed 路徑不重疊。

流程（`propagateAutoCommitFlow`，`scripts/propagate.mjs:1233`）：

1. `collectCladeManagedRelPaths` — 算出三類 clade-managed 路徑：
   - vendor targets（`listVendorTargets`）
   - plumbing（`.claude/hub.json`、`.claude/.hub-state.json`）
   - LOCKED 投影檔（`.claude/{rules,skills,hooks,agents,commands}/` 帶 banner）
   - sync-to-agents 投影目標（`.codex/`、`.agents/`、`AGENTS.md`、`sync-to-agents.config.json`）
2. 對 dirty 檔案分流：
   - clade-managed dirty → `dumpRescuePatch` 寫到 `.clade/rescue/<label>-<ts>.patch` 後 `resetPathsToHead` 還原
   - user WIP → 記下路徑、不動、保留 unstaged
3. Reset 後若仍有 unmerged path → abort（避免 commit 殘破狀態）
4. 寫 `hub.json` + `runConsumerSync`
5. **Diff-based stage**：sync 後重掃 dirty，扣掉 user WIP 與 `.clade/rescue/` 路徑，剩下的就是 clade-managed 變動 → `gitAddPaths`（分批，避免單次 argv 超長）
6. `git diff --cached --shortstat` 為空 → skip commit
7. `git commit --no-verify -m "..."`（commit 用 `--no-verify` — 投影層已在 clade 端跑過 `vp check`，consumer pre-commit hook 常對 vendored bundle 有 false positive，無人值守不該被擋）
8. `git push origin <current-branch>`

**為什麼用 diff-based stage 而不是路徑列舉**：路徑列舉永遠漏（沒 LOCKED banner 的 sync-to-agents 寫入抓不到；新 vendor target 加進來時忘了更新清單）。Diff-based 永遠正確：「sync 後 dirty - user WIP - rescue patch = clade-managed 變動」。

---

## 4. `propagateMainFlow` 內部七步詳解

`scripts/propagate.mjs:970`。最常用 flow，邏輯最複雜，逐步拆解：

### Step 1: 讀 hub.json + 算 willBump

```js
let willBump = manifest.version !== targetVersion
```

注意：`willBump` 用 `let` 而非 `const`。dirty consumer 走完 reset 後**會重算**（見 Step 2）。

### Step 2: `resetCladePlumbing(gitTop)` — 還原 plumbing

`scripts/propagate.mjs:2143`。預先 reset `.claude/hub.json` 與 `.claude/.hub-state.json` 到 HEAD。

**為什麼**：兩個檔案是 clade 寫的權威狀態，任何 dirty / UU 都是先前 propagate 失敗殘留。如果不先 reset：

- `auto-stash -u` 會把 dirty / UU 的 plumbing 一起包進 stash
- 寫新版投影後 `stash pop` 必衝突
- 衝突 marker 寫進 `hub.json` → 下一次 `JSON.parse` 失敗 → plugin sync 永遠 skip
- 多輪 propagate 進入 whack-a-mole 迴圈

**重算 willBump**：reset 後 `manifest` 可能變回 HEAD 舊版本，必須重讀重算，否則會踩到「working tree 上次寫了新版但沒 commit → 這次讀 working tree 誤判 willBump=false → 不寫 → reset 又退回 HEAD 舊版」的淨退版 bug。

```js
if (resetPlumbing.length > 0) {
  manifest = JSON.parse(await readFile(hubJson, 'utf8'))
  willBump = manifest.version !== targetVersion
}
```

### Step 3: `resetCladeManagedProjections(gitTop)` — 還原 LOCKED 投影檔

`scripts/propagate.mjs:2183`。掃描 `.claude/{rules,skills,hooks,agents,commands}/` + `.agents/` + `.codex/` 下任何含 `🔒 LOCKED — managed by clade` banner 的檔案，全部 reset 到 HEAD。

**為什麼包含 `.agents/` + `.codex/`**：`sync-to-agents.mjs`（user-global script）寫的 derived 投影自從注入同樣的 LOCKED banner signature 後，這兩個目錄也屬於 clade-managed。過去這層逃出 reset 範圍 → derived UU 被 auto-stash 包進去 → pop 重生新衝突的 whack-a-mole。

**對 dirty target 的處理**：
- log warning 列出 user 改過的 LOCKED 檔（提示「reflog 30 天可救 + governance: 先回 clade 改」）
- 走 `resetOrRemovePath`（`scripts/propagate.mjs:1528`）：
  - 路徑在 HEAD → `git checkout HEAD -- <file>`
  - 路徑不在 HEAD（首次散播） → `git rm --cached --ignore-unmatch` + `rm -f`，讓後續 sync 重寫乾淨副本

**為什麼不在 HEAD 要刪而不是 ignore**：如果 ignore，dirty 檔留下 → `auto-stash -u` 包進去 → `sync-vendor --force` 寫新版 → pop AA conflict（TD-005 recurrence）。改成「不在 HEAD 直接刪」讓 auto-stash 沒東西可包。

### Step 4: `resetCladeManagedVendorTargets(gitTop, consumerPath, manifest)` — 還原 vendor 散播檔

`scripts/propagate.mjs:2249`。對齊 Step 3 的風格，但範圍是 vendor targets（`scripts/review-gui.mts`、`.github/actions/<name>/*`、`vendor/snippets/*` 等 — 由 `listVendorTargets` 推導）。

跟 Step 3 多了一步：**先 `dumpRescuePatch` 再 reset**。Vendor 檔比 LOCKED rule/skill 更常被 user 改（experimentation 場景），rescue patch 是 30 天逃生口（也存在 git reflog，但 patch 更直觀）。

### Step 5: 重新計算 dirty 狀態 + unmerged precheck

Reset 後可能整個 working tree 變 clean（如果 dirty 來源全是 clade-managed），重讀 `git status --porcelain` 重算 `isDirty`。

**Unmerged precheck**：如果 `.claude/` / `.agents/` / `.codex/` 下還有 UU/AA/DU/UD/AU/UA/DD 狀態檔 → 直接 skip 該 consumer。理由：auto-stash 會把 conflict marker 包進去再 pop 出來重生衝突，進入 whack-a-mole。提示 user 用 `sed` 清 marker 後 `git add` 解掉。

### Step 6: `maybeStash` — auto-stash user WIP

`scripts/propagate.mjs:2042`。對乾淨 WT 回傳 null（不 stash）。對 dirty WT：

- `--no-stash` → throw `dirty-skip` 讓 caller skip
- 否則：列出要被 stash 的 untracked sample（避免 user 不知道整晚 untracked 被收走 — 真實事故過），然後 `git stash push -u -m clade-propagate-v<X>-<ts>`

Stash tag 帶 timestamp，給後續 `handleStaleStashes` 識別「本次 propagate 留下的 vs. 殘留殭屍」。

### Step 7: write hub.json + `runConsumerSync` + 分支處理

```js
if (willBump) {
  manifest.version = targetVersion
  await writeFile(hubJson, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  // post-write validation
  JSON.parse(await readFile(hubJson, 'utf8'))
}
const syncOk = await runConsumerSync(consumerPath)
```

**Post-write validation**：寫完立即 `JSON.parse`，catch 罕見 fs error 或被別 process 同時寫造成的 corruption。失敗 → abort 該 consumer，提示「手動 fix 或 `git checkout HEAD -- hub.json`」。

接下來分支：

- **Clean WT**：`git add -A` → `git diff --cached --shortstat` 檢查 → commit → push
- **Dirty WT + stash 成功（local-only）**：`git add -A`、不 commit、不 push、回傳 `bumped-local`，stash pop 還原 user WIP 到 unstaged
- **Dirty WT + stash 失敗（fallback）或 `--mix-dirty`**：寫投影到 dirty WT、不 stage、不 commit、回傳 `bumped-local`，user WIP 與投影更新混雜需自行區分
- **Dirty WT + `--no-stash`**：skip

`bumped-local` 是 propagate 結束 summary 會強調的狀態 — user 必須去 consumer 自己 `git reset HEAD` + selective `git add <file>` 後 commit，否則會把 clade 投影層跟自家業務檔一起 commit。

---

## 5. `runConsumerSync` 內部子流程

`scripts/propagate.mjs:1731`。在 consumer cwd 跑：

| 子步驟 | Script / Function | 寫到哪 |
| --- | --- | --- |
| 1. patchHubScripts | `scripts/propagate.mjs:1695` | `package.json` 的 `scripts.*` |
| 2. sync-rules | `scripts/sync-rules.mjs`（cwd=consumer） | `.claude/{rules,skills,hooks,agents,commands}/` + `.hub-state.json` |
| 3. sync-vendor --force | `scripts/sync-vendor.mjs --force`（cwd=consumer） | `scripts/*`、`vendor/*`、`.github/actions/*` |
| 4. ensureCladeRegenerateDriver | `scripts/propagate.mjs:677` | `.gitattributes` + `git config merge.clade-regenerate.driver` |
| 5. runConsumerSanitization (if profile) | `scripts/propagate.mjs:1928` | 對 `.claude/.hub-state.json` 列出的檔案套 `sanitizeText` |
| 6. sync-to-agents | `~/.claude/scripts/sync-to-agents.mjs`（user-global） | `.codex/`、`.agents/`、`AGENTS.md`、`.claude/sync-to-agents.config.json` |
| 7. migrateRenamedVendorPaths | `scripts/propagate.mjs:1823` | 改 `.claude/settings.json` hook command；舊路徑 `git mv` / `git rm` |
| 8. runConsumerFormat | `scripts/propagate.mjs:2008` | 跑 `pnpm/npm run format`（若 `package.json` 有 `format` script） |

任何步驟硬失敗（sync-rules / sync-vendor / sync-to-agents 非 zero exit）→ `runConsumerSync` 回 false → caller abort 該 consumer 不 commit。

`sync-to-agents` 不存在於 user-global 路徑（不同機器設定）→ softFail，log 後回 true（不擋主流程）。

`runConsumerFormat` 失敗 → 只 log warning，不阻擋 commit。

### Sanitization 在哪一步插入

```
sync-rules → sync-vendor → driver setup → [sanitize] → sync-to-agents
```

關鍵：sanitize **在 sync-to-agents 之前跑**，這樣 sync-to-agents 讀已 sanitize 的 `.claude/` 投影到 `.agents/.codex/`，自然帶 sanitized 內容。

**不**在 sanitize 後重跑 sync-rules — 會把 clade 原始檔再寫回，循環覆蓋 sanitize 成果。

---

## 6. Dirty consumer × flow 矩陣

| Working tree 狀態 | `flow=main` | `flow=pr` | `flow=auto-commit` |
| --- | --- | --- | --- |
| **Clean** | 寫投影 + commit + push | stash(noop) + 切 branch + 寫投影 + commit + 切回 base | 寫投影 + commit + push |
| **Dirty, clade-managed only** | reset 還原（dirty 消失）→ 視為 clean 走完整流程 | 同左 | rescue dump + reset + commit clade paths + push |
| **Dirty, user WIP only** | auto-stash → 寫投影 → stage → 不 commit → pop user WIP（`bumped-local`） | auto-stash → 切 branch → 寫投影 → commit → 切回 base → pop | reset 不影響 user WIP，stage 只挑 clade paths → commit + push |
| **Dirty, mixed (clade-managed + user WIP)** | reset clade-managed → auto-stash user WIP → 寫投影 → stage → 不 commit → pop | reset clade-managed → auto-stash user WIP → 切 branch → 寫投影 → commit → 切回 base → pop | rescue dump clade-managed → reset → 保留 user WIP → 寫投影 → stage 只挑 clade paths → commit + push |
| **Dirty, unmerged (UU/AA) in `.claude/`/`.agents/`/`.codex/`** | abort + skip（提示 `sed` 清 marker） | abort + skip | abort + skip |
| **`--no-stash`** | dirty 直接 skip | dirty 直接 skip（PR flow 不容忍 dirty checkout） | 不適用（auto-commit 自己有 reset 流程） |
| **`--mix-dirty`** | 寫投影到 dirty WT、不 stage、不 commit、不 push | 不適用 | 不適用 |

---

## 7. Plugin sync — `runPluginSync`

`scripts/propagate.mjs:904`。每次 propagate 都跑（即使 `hub.json` 已對齊 targetVersion）— 因為 `hub.json` 對齊 ≠ plugin cache 對齊。

流程：

1. `--skip-plugins` → 跳過
2. `claude` CLI 不在 PATH → 跳過（環境問題不該擋同步）
3. 重讀 `hub.json`（commit flow 可能剛寫過）
4. `auditPluginDrift`（`scripts/lib/plugin-sync.mjs:116`）算 drift
5. drift / missing 的 plugin → `updatePluginsForConsumer`（呼叫 `claude plugin install` 或 `update`）
6. `findOrphanPlugins`（installed_plugins.json 內掛 `@clade` 但 manifest 沒列）→ 預設只 warn；`--uninstall-orphans` 才 `claude plugin uninstall`

**Concurrency = 1（強制）**：`scripts/lib/plugin-sync.mjs:39` 的 `DEFAULT_PLUGIN_CONCURRENCY = 1`。`claude plugin install/update/uninstall` 寫的是全域單檔 `~/.claude/plugins/installed_plugins.json`，CLI 內部有 file lock，並行寫 contention 反而慢 ~25%（實測 cap=4）。Env override（`CLADE_PLUGIN_CONCURRENCY`）保留給未來 CLI 加 batch API。

---

## 8. `--audit-only` 模式

`scripts/propagate.mjs:572`。不寫不 commit，只列每個 consumer 的 plugin drift + orphan。輸出範例：

```
▸ /Users/jane/work/acme-frontend  (hub.json v1.3.118)
  ✓ aligned  hub-core              v1.3.118
  ↻ drift    hub-framework-nuxt    1.3.115 → 1.3.118
  + missing  hub-auth-better-auth  — → 1.3.118
  ✗ orphan   hub-db-runtime-cf-workers  v1.3.110 (manifest 未列)
```

用途：散播大版本前先評估影響範圍，特別是 `+ missing`（新加的 plugin 第一次散播）會跑 `plugin install` 而非 `update`，行為差異不小。

---

## 9. Stale stash 處理

`handleStaleStashes`（`scripts/propagate.mjs:481`）在 propagate 結束時對所有 consumer + clade 自身掃 `clade-propagate-*` stash 殭屍。

**過期判定**：stash tag 帶 timestamp，早於本次 propagate 開始時間視為過期（這次的 stash 留給 user 自己 pop / drop）。

**預設**：`prune=true` — 自動 `git stash drop` 過期 stash。理由：pop 失敗的殘留會無限累積，每次 propagate 都帶著一堆殭屍 stash 阻礙 review。Drop 後 ~30 天內仍可 `git fsck --lost-found` 救回 unreachable commit。

**`--keep-stale-stashes`** → 純警示不 drop（回到舊行為）。

---

## 10. Audit sweeps（propagate 結束後）

| Sweep | 函數 | 目的 |
| --- | --- | --- |
| Legacy vendor paths | `auditNoLegacyVendorPaths` | 確認 `RENAMED_VENDOR_PATHS` migration 在所有 consumer 都生效 |
| MCP codebase-memory | `auditMcpCodebaseMemory` | 警告 consumer 的 `.mcp.json` 缺 `codebase-memory-mcp` entry（`/oops` 等 skill 需要） |
| Digest cadence | `checkDigestCadence` | `docs/digests/` 最新檔超過 14 天 → 提醒跑 `improvement-digest.mjs` |
| Local rule overrides | `auditLocalRuleOverrides` | 警告 consumer `.claude/rules/local/*.md` 提到 clade core 但缺 `> Overrides:` 宣告 |
| Business activity drift | `auditBusinessActivityDrift` | 比對 commit metric vs `business_activity` manual flag |
| clade-self skill symlinks | `auditCladeLocalSkillSymlinks` | 偵測 clade 自身 `.claude/skills/*` 失效 symlink |

純警示，不阻擋。Audit 結果幫維護者排優先級補規約 / 補配置。

---

## 11. Claim-aware partition（多 session 並行）

`scripts/propagate.mjs:784` + `vendor/scripts/claim-helper.mjs`。

**場景**：你在多台機器（或同台機器多個 worktree）跑多個 Claude Code session 改不同 consumer 時，consumer 端的 `.clade/claims/<session-id>.json` 會記下「哪些路徑屬於別 session 還活著的工作」。

**propagate 行為**：

- `readActiveClaims(consumerPath)` 讀活著的 claim（TTL 24h）
- 非空 → log warning `「N active session claim(s) on this consumer」`
- **不阻擋** auto-stash — claim 只是 awareness（避免你不知道 propagate auto-stash 會把別 session WIP 一起包走）
- 對 publish 也有 `scanCrossConsumerClaims`（`scripts/publish.mjs:104`）做同樣的 cross-consumer 掃描

設計取捨：claim 不擋 propagate，因為「別 session 在改 consumer」跟「我要散播 clade 標準層」其實是兩件正交的事。Awareness > enforcement 在這個層級足夠。

詳見 `rules/core/session-claims.md`（如果你的 fork 啟用 claims 機制）。

---

## 12. Failure modes — 診斷手冊

### 12.1 `hub.json 解析失敗：Unexpected token <`

**症狀**：`▸ /path/to/consumer (flow=main)` 後立刻 `✘ hub.json 解析失敗`。

**Root cause**：先前 propagate 失敗時把 conflict marker (`<<<<<<< Updated upstream` ... `>>>>>>> Stashed changes`) 寫進 `hub.json`。

**診斷**：
```bash
cd <consumer> && cat .claude/hub.json | head
```
看到 `<<<<<<<` 確認。

**修法**：
```bash
cd <consumer>
git checkout HEAD -- .claude/hub.json .claude/.hub-state.json
# 重跑 propagate（resetCladePlumbing 應該也會處理，但既有破檔需先還原）
```

### 12.2 Stash pop 衝突 — `user WIP 仍保留為 stash`

**症狀**：propagate 結束 summary 出現
```
⚠ stash pop 衝突 — user WIP 仍保留為 stash (label 'clade-propagate-v1.3.118-1731234567890')
```

**Root cause**：auto-stash 包進去的某個檔案 base 跟 propagate 寫的新版本不同，3-way merge 失敗。最常見：投影層的 LOCKED 檔（如果 Step 3 reset 範圍漏掉某 dir），或 vendor 散播檔（Step 4 reset 範圍漏掉某 target）。

**診斷**：
```bash
cd <consumer>
git stash list | grep clade-propagate    # 確認 stash 還在
git status                                # 看 UU/AA 狀態
git stash show -p stash@{N}              # 看 stash 內容
```

**修法**：
```bash
# 對每個 UU 檔：保留 clade 寫入端、丟 stashed 端
sed -i '' '/^<<<<<<< Updated upstream$/d; /^=======$/,/^>>>>>>> Stashed changes$/d' <file>
git add <file>
git stash drop stash@{N}
```

**NEVER**：
- `git reset --hard` — 會清掉 working tree 變更
- `git clean -fd` — 會清掉 untracked 檔（含 stash 內 untracked 還原前的暫存）

### 12.3 Orphan plugin 持續被偵測但沒被 uninstall

**症狀**：每次 propagate 都印
```
Orphan plugins: detected=1 uninstalled=0
  /path/to/consumer — detected: hub-old-module@1.3.115
```

**Root cause**：預設只 warn 不 uninstall（避免誤殺 user 手動裝的 plugin）。

**修法**：確認 orphan 確實該清後：
```bash
node scripts/propagate.mjs --uninstall-orphans
```

### 12.4 Sanitization 有 forbidden token 殘留 warning

**症狀**：propagate 過程中 stderr 印
```
⚠ consumer-sanitize: rules/some-rule.md: residual acme-internal
```

**Root cause**：consumer 的 `sanitization_profile.consumer_name_map` 沒列到該 token 變體（例如忘了 hyphenated 版本、case-folded 版本）。

**診斷 + 修法**：
```bash
# 在 clade 端查 source
grep -r "acme-internal" rules/ plugins/ vendor/
# 補進 registry/consumers.json 的 sanitization_profile.consumer_name_map
# 重跑 propagate
```

詳見 [`./SANITIZATION_GUIDE.md`](./SANITIZATION_GUIDE.md)。

### 12.5 `claude plugin install/update` 失敗

**症狀**：
```
⚠ hub-foo@clade install failed: <error>
```

**常見 root cause**：
1. `claude` CLI 版本過舊 — `claude --version` 確認
2. marketplace 註冊狀態 — `claude plugin marketplace list` 確認 `clade` 在列
3. 並行寫 `installed_plugins.json` race — 確認沒設 `CLADE_PLUGIN_CONCURRENCY > 1`

**診斷**：手動跑指令看完整錯誤：
```bash
cd <consumer>
claude plugin install hub-foo@clade --scope project
```

### 12.6 HEAD 在 commit 之間跳號（並行 publish race）

**症狀**：propagate 跑到一半某 consumer commit 失敗，git log 顯示 commit hash 跟 publish 時印的不同。

**Root cause**：你正在 main 上跑 propagate，**另一個 session** 也在同一個 clade main worktree 跑 publish.mjs，HEAD 被搶走。

**診斷**：
```bash
cd ~/path/to/clade
git log --oneline -5
# 對照 publish.mjs 印的 commit hash
```

**修法**：見 [`./PITFALLS.md`](./PITFALLS.md) §「並行 session 在 main 跑 publish 互踩」。

### 12.7 Sync-rules 寫的 banner 把 frontmatter 推走

**症狀**：consumer 端 `.claude/rules/foo.md` 開頭是 `<!-- 🔒 LOCKED ...` 而非 `---`，Claude Code 載入時所有 path-scoped rule 變成 always-load，consumer memory usage 暴增。

**Root cause**：banner 注入沒做 frontmatter-aware（直接前綴）。

**修法**：見 [`./PITFALLS.md`](./PITFALLS.md) §「sync banner 必須 frontmatter-aware」。已修在 `injectRuleBanner` / `injectCommandBanner` / `injectAgentBanner` / `injectSkillBanner`（`scripts/sync-rules.mjs:469` 起），但 fork 時若加新類型 sync 函數必須遵守同樣模式。

### 12.8 `propagate.mjs refuses to run from a non-main worktree`

**症狀**：preflight 直接退出。

**Root cause**：你在 git worktree（非 main 那條）下跑 propagate。

**修法**：`cd` 回 main worktree（通常是初始 clone 那個目錄）後重跑。多 worktree 開發時想散播，merge-back 到 main 再從 main 散。

---

## 13. 用 `--dry-run` 安全先看

任何時候不確定 propagate 會做什麼，先：

```bash
node scripts/propagate.mjs --dry-run
```

`--dry-run` 在每個 sub-flow 都有對應路徑：
- `propagateMainFlow`：印 `--dry-run; would <action>`，不 stash、不 reset、不寫
- `propagatePrFlow`：印 `--dry-run; would <checkout/create branch> + ...`，最後 unstash
- `propagateAutoCommitFlow`：dry-run 早退在 reset 之前，**不 dump rescue patch**、不 reset、不寫
- `runConsumerSanitization`：列計算 `changed / skipped / total`，但 `if (DRY_RUN) continue` 不寫檔
- `handleStaleStashes`：列 prune 計畫但不執行 `git stash drop`

注意：`--dry-run` 不 100% 隔離（claim 掃描、git status 讀取仍會跑，但只讀不寫）。在 worktree 完全不能動的 case（pre-deploy freeze）仍要小心 `runConsumerSanitization` 的早期 `chmod 0o644` 嘗試 — 該行用 `.catch(() => {})` 保護，理論上 dry-run 走不到（前面已 `continue`）。

---

## 延伸閱讀

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — 高階概念
- [`./SANITIZATION_GUIDE.md`](./SANITIZATION_GUIDE.md) — sanitization profile 詳解
- [`./PITFALLS.md`](./PITFALLS.md) — 中央倉維護者常見踩雷 cookbook
- Source: `scripts/propagate.mjs` 每個 export 函數頂部都有 docstring
