# Pitfalls — 中央倉維護者常見踩雷 cookbook

> 12 條中央倉維護者實際撞過的牆 + Root cause + Prevention + Fix。每條獨立可查，按主題分群。所有 example 用 neutral fixtures（`acme-corp` / `wonka-industries` / `jane.doe@example.com` / `/Users/jane/` 等），不對應任何真實組織。

讀完[`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md)再回來看本文，pitfall 描述會比較有 context。

---

## 並行 / 多 session

### 1. 並行 session 在 main 跑 publish 互踩

**症狀**：

- 你跑 `node scripts/publish.mjs patch` 看到 commit 成功 + tag v1.3.119
- 過幾秒 `git log --oneline` 顯示 HEAD 是 v1.3.120 — 你的 commit 還在但 tag 對不上
- 或 publish.mjs 跑到一半 `git add -A` 把別 session 的 staged file 也一起 commit 進你的版本 bump commit

**Root cause**：

兩個 Claude Code session 都在 clade main worktree 同時跑 publish.mjs。`git add -A` 是全 working tree stage，會吞別 session 剛 stage 但還沒 commit 的檔。`git commit` 之間 HEAD 可能被別 session 的 commit 插隊跳號。

更糟：如果 publish 已 push 到 origin，別 session 接下來 `git pull` 拿回你的版本後又 push 自己的版本，兩條 history 互踩出現混亂的 fast-forward / merge commit 鏈。

**Prevention**：

- 同一時間只在一個 session 操作 clade main worktree（用 git worktree 做 feature branch 分離）
- Publish 前先 `git status` + `git stash list` 確認沒有別 session 的 staged WIP
- `publish.mjs` 已有 `scanCrossConsumerClaims` 掃 active session，看到 warning 就停下確認

**Fix**：

如果偵測到 race 中途，**讓出控制權**勝過拆 commit：

```bash
# 看 reflog 確認別 session 的 commit hash
git reflog --date=iso | head -20

# Reset 到你動手前的 HEAD（ORIG_HEAD 通常就是）
git reset --hard ORIG_HEAD

# 重跑 publish — 你的版本號會自動 bump 過別 session 已 publish 的版本
node scripts/publish.mjs patch
```

不要硬拆別 session 的 commit（會破壞他們的 push history）。讓你的版本號重算往前疊就好。

---

### 2. 同檔交錯 WIP three-way 重建

**症狀**：

- 你跟別 session 改同一個檔（例如 `rules/core/commit.md` 兩個 session 同時編輯）
- 直接 `git add rules/core/commit.md` 會把別 session 的改動一起 stage
- `git commit` 完才發現自己的 commit 含別 session 沒準備好的內容

**Root cause**：

`git add <file>` stage 的是當前 working tree 全部內容，不是「diff 你做的」。如果別 session 已經 staged 又繼續編輯同一檔，你的 `git add` 會把混合內容 staged。

**Prevention**：

- 同檔交錯編輯前先確認別 session 狀態 — `git status` 看 staged / unstaged，`git diff --cached <file>` 看別 session staged 什麼
- 同一檔避免兩 session 同時編輯（用 git branch / worktree 隔開）

**Fix（已撞到）**：

Three-way 重建救法 — save full / reset / re-apply mine / stage / restore full：

```bash
# 1. 把當前混合狀態整檔備份
cp rules/core/commit.md /tmp/commit.md.full

# 2. Reset 到 HEAD 拿純淨版
git checkout HEAD -- rules/core/commit.md

# 3. 純淨版上重做「只屬於我」的編輯
$EDITOR rules/core/commit.md   # 只加你的部分

# 4. Stage 只屬於你的版本
git add rules/core/commit.md

# 5. 把混合 full 還原回 working tree（保留別 session WIP unstaged）
cp /tmp/commit.md.full rules/core/commit.md

# 6. Commit 只有你的部分
git commit -m "..."

# 7. 別 session 的 WIP 仍在 working tree（vs HEAD diff）等他們繼續處理
```

關鍵：**禁止** `git add -A` / `git add .` — 永遠 selective stage by file path。

---

### 3. Publish 前必檢 branch == main

**症狀**：

- 跑 `node scripts/publish.mjs patch` 成功
- `git push` 把你以為的 v1.3.119 推到 origin，過幾分鐘 consumer 端 propagate 沒拿到新版
- `git log origin/main` 確認 — 你 push 的其實是 feature branch（例如 `wip-some-experiment`），origin/main 還在 v1.3.118

**Root cause**：

並行多 session 工作時，某個 session 可能 `git checkout feature-branch` 後忘了切回 main 就 close。下一個 session 看到 working tree clean 直接 publish，但 HEAD 在 feature branch 上 → publish 的 tag + commit 都在 feature branch → propagate 拿不到。

更糟：如果 feature branch 含未準備好的實驗 commit，publish.mjs 的 `git commit -m "🧹 chore: 發布 v..."` 會把那些實驗 commit 包進「v1.3.119 包含」的 history，後續 propagate 散播時所有 consumer 都拿到實驗代碼。

**Prevention**：

Publish 前固定查：

```bash
git branch --show-current   # 必須是 main
git status                  # 必須 clean（或預期的 dirty 範圍）
git log --oneline -5         # 確認最近 commit 是預期的
```

如果你的 fork 自動化程度高，可以在 `publish.mjs` main flow 開頭加：

```js
const branch = (await execFile('git', ['branch', '--show-current'], { cwd: repoRoot })).stdout.trim()
if (branch !== 'main') {
  fail(`publish 必須在 main branch 上跑，當前在 '${branch}'`)
}
```

**Fix（已 push 到 feature branch）**：

```bash
# 1. 確認 feature branch 上的 publish commit hash + tag
git log --oneline -3
git tag --contains HEAD

# 2. Cherry-pick publish commit 到 main
git checkout main
git cherry-pick <publish-commit-hash>

# 3. Tag 移到正確的 commit
git tag -d v1.3.119
git tag v1.3.119

# 4. Push main + force-update tag
git push origin main
git push origin v1.3.119 --force

# 5. Feature branch 上的孤立 tag 刪掉
git checkout feature-branch
git reset --hard HEAD~1   # 砍掉 publish commit（已在 main）
git push origin feature-branch --force-with-lease

# 6. 散播
git checkout main
node scripts/propagate.mjs
```

---

## Sync / Banner / Frontmatter

### 4. Sync banner 必須 frontmatter-aware

**症狀**：

- Consumer 端某個 rule 檔（例如 `.claude/rules/some-rule.md`）開頭是 `<!-- 🔒 LOCKED ...` 而非 `---`
- 該 rule 的 frontmatter `paths:` 完全失效 — Claude Code 把它當 unconditional always-load
- Consumer memory usage 暴增（從 ~40k 跳到 ~200k），因為原本 path-scoped 的 rule 全變 always-load

**Root cause**：

Sync script 注入 LOCKED banner 時直接前綴：

```js
// 錯誤實作
const final = banner + body
```

如果 source 開頭是 YAML frontmatter（`---\ndescription: ...\npaths: ['src/**/*.ts']\n---\n...`），banner 注入後變成：

```
<!-- 🔒 LOCKED ... -->
---
description: ...
paths: ['src/**/*.ts']
---
...
```

Claude Code 的 frontmatter parser 只認**第一行就是 `---`** 為 frontmatter，看到第一行是 `<!--` 直接放棄 → frontmatter 整段被當普通內文 → 沒 paths declaration → unconditional always-load。

**Prevention**：

任何 sync 函數注入 banner **必須** frontmatter-aware：

```js
// 正確實作（見 scripts/sync-rules.mjs:469 injectRuleBanner）
function injectRuleBanner(body, origin, name) {
  const banner = makeBanner(origin, name)
  if (body.startsWith('---\n')) {
    const fmEndIdx = body.indexOf('\n---\n', 4)
    if (fmEndIdx > 0) {
      const splitAt = fmEndIdx + 5   // skip '\n---\n'
      return body.slice(0, splitAt) + banner + body.slice(splitAt)
    }
  }
  return banner + body
}
```

`sync-rules.mjs` 有 4 個 frontmatter-aware injector（`injectRuleBanner` / `injectCommandBanner` / `injectAgentBanner` / `injectSkillBanner`），如果你 fork 後新增 sync 類型（例如 `injectAgentSnippetBanner`），必須複製同樣邏輯。

**Regression guard**：`scripts/sync-rules.mjs:1003` 有 `checkRuleFrontmatterHygiene` 偵測 projection 開頭不是 `---` 但 source 有 frontmatter → emit drift report `rule-projection-frontmatter-buried`。`--check` 模式會 exit 2 阻擋。

**Fix（已撞到）**：

```bash
# 1. 確認 root cause
head -5 <consumer>/.claude/rules/affected-rule.md
# 看到開頭是 <!-- 而非 ---

# 2. 修 clade 端 sync 函數加 frontmatter-aware 邏輯
$EDITOR scripts/sync-rules.mjs

# 3. 重跑 propagate
node scripts/propagate.mjs

# 4. Consumer 端確認
head -5 <consumer>/.claude/rules/affected-rule.md   # 應該是 ---
```

---

### 5. Dirty consumer propagate auto-stash pop 衝突無限迴圈

**症狀**：

- 每次跑 `node scripts/propagate.mjs` 某個 consumer 都印
  ```
  ⚠ stash pop 衝突 — user WIP 仍保留為 stash (label 'clade-propagate-v...')
  ```
- `git stash list` 看到一堆 `clade-propagate-v*` 殭屍 stash
- Consumer worktree 有 UU 狀態檔（`.claude/hub.json` 或 `.claude/.hub-state.json` 含 `<<<<<<< Updated upstream`）

**Root cause**：

Consumer 的 plumbing（`hub.json` / `.hub-state.json`）或 LOCKED 投影檔有先前 propagate 留下的 dirty / UU 狀態：

1. 你的 propagate auto-stash 把 dirty / UU plumbing 一起 stash
2. 寫新版 plumbing 到 working tree
3. `git stash pop` 試圖把 stashed 版本 merge 回新版 → 3-way merge 失敗 → UU
4. 下一次 propagate 偵測到 UU plumbing → auto-stash 把 UU 包進去 → 又 pop 出新衝突
5. 無限循環，stash 殭屍累積

**Prevention**：

`propagate.mjs` 已有三層防線（見 [`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md) § 4）：

1. **`resetCladePlumbing`**（`scripts/propagate.mjs:2143`）：auto-stash 之前先 reset `hub.json` / `.hub-state.json` 到 HEAD
2. **`resetCladeManagedProjections`**（`scripts/propagate.mjs:2183`）：reset 所有 LOCKED 投影檔到 HEAD
3. **`resetCladeManagedVendorTargets`**（`scripts/propagate.mjs:2249`）：reset 所有 vendor 散播檔到 HEAD（dump rescue patch 後）

外加 **unmerged precheck**（`scripts/propagate.mjs:1048`）：如果 reset 後 `.claude/` / `.agents/` / `.codex/` 還有 UU/AA 狀態 → 直接 skip 該 consumer，不進 auto-stash 流程。

如果你 fork 後加新的「中央倉寫入路徑」（例如 `vendor/extra-config/`），必須延伸對應的 reset 函數涵蓋新路徑，否則該路徑的 dirty 仍會被 auto-stash 包進去出問題。

**Fix（已撞到無限迴圈）**：

```bash
cd <consumer>

# 1. 看 UU 檔
git status | grep "^UU "

# 2. 對每個 UU plumbing 檔：保留 clade 寫入端、丟 stashed 端
sed -i '' '/^<<<<<<< Updated upstream$/d; /^=======$/,/^>>>>>>> Stashed changes$/d' .claude/hub.json
sed -i '' '/^<<<<<<< Updated upstream$/d; /^=======$/,/^>>>>>>> Stashed changes$/d' .claude/.hub-state.json
git add .claude/hub.json .claude/.hub-state.json

# 3. JSON.parse 驗證
node -e "JSON.parse(require('fs').readFileSync('.claude/hub.json', 'utf8'))"
node -e "JSON.parse(require('fs').readFileSync('.claude/.hub-state.json', 'utf8'))"

# 4. Drop 殭屍 stash
git stash list | grep clade-propagate
git stash drop stash@{0}   # 從大 index 開始 drop（避免 index 位移）

# 5. 重跑 propagate
cd ~/path/to/clade
node scripts/propagate.mjs
```

`propagate.mjs` 結束時的 `handleStaleStashes` 會自動 prune 過期 stash（預設行為），手動只需處理當下殘留的衝突。

---

## Dirty consumer / commit discipline

### 6. Dirty consumer 必須本地跟上最新，不強制 commit

**症狀**：

- 過去 propagate 對 dirty consumer 直接 skip（user 自治）→ consumer 永遠卡舊版
- 改回強制 `git add -A && commit` → 把 user 業務 WIP 跟 clade 投影一起 commit，多 22 個檔污染進 origin/main

**Root cause**：

兩個極端都錯：
- skip → consumer 拿不到新規則 / skill / vendor，標準散播失效
- 強制 commit → 吞別 session WIP 進 clade chore commit，git history 混亂

**Prevention**：

`propagate.mjs` 對 dirty consumer 走 **local-only** 路線（見 [`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md) § 4 Step 7）：

1. auto-stash user WIP
2. 寫投影 + `git add -A` → 投影變更進 staged 區
3. **不 commit、不 push**
4. `git stash pop` 還原 user WIP 到 unstaged
5. 回傳 `bumped-local`，propagate summary 強調 user 必須 `git reset HEAD + selective git add <file>` 後自行 commit

**禁止**：
- 改回「dirty skip」（標準散播失效）
- 改回「強制 commit」（吞 WIP 污染 history）

**Fix（已用強制 commit 推上去）**：

```bash
cd <consumer>

# 1. 確認污染的 commit
git log -1 --stat

# 2. 抽出 clade 投影層 + 業務檔分開
# Reset 軟回退（保留 working tree + staging）
git reset --soft HEAD^

# 3. Selective add 只 clade 投影層
git reset HEAD
git add .claude/hub.json .claude/.hub-state.json scripts/* .gitattributes
git commit -m "🧹 chore: 升級 clade 至 v..."

# 4. 業務檔 user 自己決定 commit 還是繼續編
git status   # 剩下都是 user WIP
```

如果已 push 到 origin，需要 force-push 修 history：

```bash
git push origin <branch> --force-with-lease
# 通知 team 拉新版 + 重 rebase 自家 feature branch
```

---

### 7. Selective stage discipline — 永遠不用 `git add -A` / `git add .`

**症狀**：

跟 #6 類似 — 把 propagate 投影層跟自家業務檔一起 commit。

**Root cause**：

`propagate.mjs` 對 dirty consumer 流程結束時 staged 區是 clade 投影層、unstaged 區是 user WIP。如果 user 在 `propagate.mjs` 完成後立刻：

```bash
git add -A && git commit -m "feat: add new feature"
```

→ staged + unstaged 全部進 commit，「feat: add new feature」變成包含 clade 投影 + 自家業務檔的混合 commit。

**Prevention**：

任何 consumer 端 commit **必先**：

```bash
# 1. 先撤掉 propagate 的 staging
git reset HEAD

# 2. Selective add 自家業務檔（明確列檔名）
git add server/api/some-new-endpoint.ts components/SomeNewComponent.vue

# 3. Commit
git commit -m "feat: add new feature"

# 4. 之後再單獨 commit clade 投影層
git add -A   # 此時 unstaged 只剩 clade 投影層
git commit -m "🧹 chore: 同步 clade 至 v..."
```

或在你的 consumer fork 用 `/spectra-commit` skill / 自家 commit slash command — 內建走 selective stage flow。

ad-hoc `git commit` 場景必須記住先 `git reset HEAD`。

---

## 投影檔 / Sync 治理

### 8. Derived projection (`.agents/` / `.codex/`) merge-back 治理三層

**症狀**：

- 你在 consumer 上跑 `wt-helper merge-back` 把 worktree 改動合回 main
- Merge-back 把 `.agents/` 或 `.codex/` 下 derived 投影檔的 modification 寫回 main
- 下一次 propagate 偵測到 `.agents/` 有 dirty → 進 auto-stash → pop UU → 進迴圈

**Root cause**：

`.agents/` / `.codex/` 是 `sync-to-agents.mjs`（user-global script）從 `.claude/` 重投影產生，**不該**被 user 編輯。但 merge-back 工具預設把所有 dirty 檔都合回，包含 derived 投影。

**Prevention**：

三層 fix：

1. **wt-helper merge-back fail-loud**：merge-back 工具偵測到 derived 投影 dirty → STOP，不寫回 main
2. **Sync-to-agents 源頭注入 LOCKED banner**：`~/.claude/scripts/sync-to-agents.mjs` 寫 derived 投影時注入跟 `.claude/` 一樣的 LOCKED banner signature
3. **`propagate.mjs` auto-reset 範圍涵蓋**：`resetCladeManagedProjections` 的 `SCAN_DIRS` 加 `.agents` / `.codex`（已在 `scripts/propagate.mjs:2196`）

跨倉 invariant：`LOCKED_BANNER_SIGNATURE = '🔒 LOCKED — managed by clade'` 字串在 `sync-rules.mjs` / `sync-to-agents.mjs` / `propagate.mjs` 必須完全一致，任何一處改動會破壞偵測。

**Fix（已撞到）**：

```bash
cd <consumer>

# 1. Reset derived 投影到 HEAD
git checkout HEAD -- .agents/ .codex/

# 2. 重跑 sync-to-agents 拿新版
node ~/.claude/scripts/sync-to-agents.mjs

# 3. 重跑 propagate
cd ~/path/to/clade && node scripts/propagate.mjs
```

如果是 sync-to-agents 寫的 banner signature 對不上，需要重新 install 你的 user-global sync-to-agents script（或 vendor 進 clade 自管）。

---

### 9. Rejected framework 孤兒投影檔 — 用 `git rm`，不是 `sed`

**症狀**：

- 你在 clade source 刪掉 `rules/modules/framework/some-experimental/` 一整個 framework variant
- 跑 propagate 後 consumer 端 `.claude/rules/some-experimental-*.md` 還在（孤兒）
- propagate 印「sed strip markers 保留 Updated upstream」建議

**Root cause**：

`propagate.mjs` 對 dirty consumer 流程預設的修法建議是：

```
sed -i '' '/^<<<<<<< Updated upstream$/d; /^=======$/,/^>>>>>>> Stashed changes$/d' <file>
```

這對「clade source 還在、只是 propagate 寫入跟 user 改動衝突」的場景有效。但對「clade source 被 rm」的孤兒檔不行 — `sed` strip marker 保留的是「Updated upstream」端的內容，但 upstream 已經沒這檔了，arguably strip marker 保留的是已 reject 的舊版內容。

**Prevention**：

- 改 `rules/modules/<group>/<variant>/` 時，刪 framework variant 必須跑 `node scripts/propagate.mjs` 一輪確認 orphan 偵測有清掉投影
- `sync-rules.mjs` 對 `rules/` 全清 orphan、對 `commands/` / `agents/` 走 banner-aware orphan（見 `scripts/sync-rules.mjs:861` 起）— banner-aware 偵測會自動清「曾被 clade 散播但 source 已不在」的孤兒
- 確認你刪的 framework 有 banner（LOCKED）— consumer 自家 commands / agents 沒 banner 永遠安全

**Fix（已撞到，自動清沒生效）**：

```bash
cd <consumer>

# 1. 列出孤兒（source 已不在）
ls .claude/rules/ | while read f; do
  test -e ~/path/to/clade/rules/core/$f || \
  test -e ~/path/to/clade/rules/modules/*/$f || \
  echo "$f orphan"
done

# 2. 直接 git rm（不要 sed strip — 內容已被 reject）
git rm .claude/rules/some-experimental-*.md

# 3. Commit
git commit -m "chore: remove orphan rule projection from rejected framework"
```

---

## 環境 / 平台

### 10. macOS `/tmp` symlink 讓 `process.argv[1] !== import.meta.url`

**症狀**：

- 寫了一個 verify / smoke-test CLI（例如 `verify.mjs`）放在 `/tmp/test-output/`
- Script 結尾的「main entry 偵測」沒觸發：
  ```js
  if (import.meta.url === `file://${process.argv[1]}`) {
    main()
  }
  ```
- 直接 `node /tmp/test-output/verify.mjs` 跑沒反應，script 沒執行 main

**Root cause**：

macOS 的 `/tmp` 是 `/private/tmp` 的 symlink。Node 把 `import.meta.url` resolve 成 `file:///private/tmp/test-output/verify.mjs`，但 `process.argv[1]` 維持 `/tmp/test-output/verify.mjs`。比對失敗 → main entry 沒觸發。

**Prevention**：

- Verify / smoke-test CLI 不要放 `/tmp/` 跑，改放 `~/scratch/` 或專案內 `scratch/` 子目錄
- 或改 main entry 偵測寫法 — 用 path normalize 後比對：

  ```js
  import { realpathSync } from 'node:fs'
  const invokedPath = realpathSync(process.argv[1])
  const currentPath = realpathSync(new URL(import.meta.url).pathname)
  if (invokedPath === currentPath) {
    main()
  }
  ```

- 或用 `--invoke` flag 強制：

  ```js
  if (process.argv.includes('--invoke') || process.env.NODE_TEST !== '1') {
    main()
  }
  ```

**Fix（撞到後）**：

```bash
# 把 script 搬出 /tmp
mv /tmp/test-output/verify.mjs ~/scratch/verify.mjs
node ~/scratch/verify.mjs
```

---

### 11. `claude plugin update` 不可並行

**症狀**：

- 你想加速 propagate，把 plugin sync 並行（`CLADE_PLUGIN_CONCURRENCY=4`）
- 實測比 cap=1 慢 ~25%，wallclock 上升、CPU usage 反降
- 偶爾 `installed_plugins.json` 出現 corrupt 內容（部分 JSON 截斷）

**Root cause**：

`claude plugin install/update/uninstall` 寫的是**全域單檔** `~/.claude/plugins/installed_plugins.json`。CLI 內部有 file lock：

- N 個並行 process 同時呼叫 → 全部排隊在 file lock
- Lock 排隊本身有 overhead（process spawn + lock acquisition + release）
- 序列跑反而沒 contention，每個 process 直接寫直接釋放

外加極端 race：lock 沒拿穩時兩個 process 同時 read-modify-write → JSON corrupt。

**Prevention**：

`scripts/lib/plugin-sync.mjs:39` 把 `DEFAULT_PLUGIN_CONCURRENCY` 硬寫成 1。Env override `CLADE_PLUGIN_CONCURRENCY` 仍保留，但**不要**改 default。

如果未來 Claude Code CLI 加 batch API（`claude plugin batch <op> <name>...`）可以重新評估。在那之前 cap=1 永遠是對的。

**Fix（撞到 corrupt installed_plugins.json）**：

```bash
# 1. Backup 受影響的檔
cp ~/.claude/plugins/installed_plugins.json /tmp/installed-corrupt.json

# 2. 確認壞掉
node -e "JSON.parse(require('fs').readFileSync(process.env.HOME + '/.claude/plugins/installed_plugins.json', 'utf8'))"
# 看到 SyntaxError 確認

# 3. 從備份還原（如果有 timeMachine / `.bak`），或手動修 JSON
$EDITOR ~/.claude/plugins/installed_plugins.json

# 4. 確認 unset env
unset CLADE_PLUGIN_CONCURRENCY

# 5. 重跑 propagate（序列模式）
cd ~/path/to/clade && node scripts/propagate.mjs
```

---

### 12. Stash 包整晚 untracked WIP 後 pop 失敗、user 跑 `git clean -fd` 永久丟資料

**症狀**：

- propagate 對 dirty consumer auto-stash 把整晚 untracked SQL migrations + WIP scripts 一起包進 stash
- pop 失敗 → user 看到 working tree 看似 clean → 跑 `git clean -fd` 想「清乾淨重來」
- 整晚 dev work 消失

**Root cause**：

`git stash push -u` 把 tracked + untracked 一起 stash。Untracked 檔在 stash 內看不到（`git status` 顯示 clean）。User 不知道有東西在 stash 裡，看 working tree clean 以為 ok 直接 clean。

**Prevention**：

`propagate.mjs` 已加三層保護（`scripts/propagate.mjs:2056` 起）：

1. **Visibility**：stash 前先列出要被 stash 的 untracked 數量 + sample 路徑：

   ```
   ⚠ 將 stash 3 個 tracked 變更 + 17 個 untracked 檔案：
        migrations/0042-add-orders-table.sql
        migrations/0043-add-products-fk.sql
        scripts/wip/seed-test-data.mjs
        ... (+14 個)
   ```

2. **Stash pop 失敗時警告**：明確列出 `NEVER 跑 git clean -fd` + 救援步驟

3. **Stash tag 帶 timestamp**：`clade-propagate-v<X>-<ts>`，後續 `handleStaleStashes` 可區分本次 vs 殘留

**Fix（已誤跑 `git clean -fd` 丟資料）**：

```bash
# 1. 立刻停止任何寫操作
# 2. git fsck 找 dangling commit
cd <consumer>
git fsck --lost-found 2>&1 | grep dangling

# 3. 對每個 dangling commit hash 看內容
git stash show -p <hash>
# 或 git show <hash>

# 4. 確認是你的 stash 後 apply
git stash apply <hash>

# 5. 把復原的檔案 commit 或 stash 到安全處
git add -A && git commit -m "rescue: recovered stash from git fsck"
```

**~30 天內**仍可救（git GC 預設 reflog expiration 90 天 + unreachable expiration 30 天）。超過就真的沒了。

---

## 額外保護

以上 12 條覆蓋核心場景。其他細項 pitfall（claude plugin cache 不會即時刷新需要重啟 session、`spectra-update --force` 會覆蓋 clade fork 的 SKILL.md、consumer monorepo 子目錄 consumerPath vs gitTop 區分等）跟你的 fork 是否啟用對應功能有關，本文不展開。撞到時：

1. 先看 [`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md) § 12 Failure modes
2. 看 `scripts/propagate.mjs` 對應函數的 docstring
3. 加進你自家 fork 的 pitfalls KB 累積

---

## 延伸閱讀

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — 中央倉設計理念
- [`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md) — propagate 流程詳解
- [`./SANITIZATION_GUIDE.md`](./SANITIZATION_GUIDE.md) — sanitization profile 指南
- Source: `scripts/propagate.mjs` / `scripts/publish.mjs` / `scripts/sync-rules.mjs` / `scripts/lib/plugin-sync.mjs`
