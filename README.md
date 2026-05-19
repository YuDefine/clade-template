# clade-template

![status](https://img.shields.io/badge/status-WIP%20v0.1.0-orange)
![license](https://img.shields.io/badge/license-MIT-blue)
![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

> 自建多專案 AI 配置中央倉的 template。把 rules / skills / hooks / vendor scripts 從**單一中央倉**散播到 **N 個 consumer 專案**，含投影層治理（LOCKED banner / chmod 444 / orphan detection）+ 版本化（semver / tag / propagate）+ 公開散播時的 sanitization layer。

## 這是什麼

如果你有 2 個以上專案都用 Claude Code / Codex / Cursor 等 AI coding agent，會踩到：

1. 同樣的 rules（"commit message 格式"、"測試紀律"、"scope discipline" 等）寫 N 次，改進時 N 個地方都要改 → 慢慢 drift
2. 同樣的 skills（spectra / handoff / design / review 等 workflow）複製貼上，bug 修一個專案沒同步到其他
3. 一個專案踩到某 pitfall、寫進 oops，其他專案明天踩同個坑 → 沒共享 knowledge base

**中央倉模式**解這個問題：rules / skills / hooks / vendor scripts 在**一個 source-of-truth repo** 編輯，透過 **propagate 機制**散播到 N 個 consumer 專案的 `.claude/` 投影層。每次改進在中央倉一處改，散播一次，所有 consumer 同步收到。

`clade-template` 提供這套模式的完整 infrastructure layer：

- `scripts/publish.mjs` — semver bump + tag
- `scripts/propagate.mjs` — 散播到 N consumer + dirty handling + sanitization
- `scripts/sync-rules.mjs` — 投影層寫入 + LOCKED banner + chmod 444 + orphan detection
- `scripts/lib/sanitization-governance.mjs` — 公開散播時的 redaction layer
- 完整 schema（`manifest.schema.json` + `registry/consumers.schema.json`）
- Test suite + audit script

Fork 後接上自家 rules / skills 即可運作。

## 適合誰用 / 不適合誰用

### 適合

- 你維護 2 個以上的 AI-coding 專案，手動同步配置吃不消
- 你想要 single source-of-truth 管理跨專案規則 / skill
- 你能接受「投影層 chmod 444」的治理風格（consumer 端不能本地修改投影檔）
- 你想要的不只是「複製貼上工具」，而是一套可長期演進的中央倉框架

### 不適合

- 你只有 1 個 AI-coding 專案 — 直接把 rules / skills 放在那個專案 `.claude/` 下即可，中央倉是 overkill
- 你想要 "AI agent 配置 marketplace"（外部 publish + npm install 模式）— 中央倉的設計前提是「你掌握中央倉與 consumer 兩端」，不是 publish 給 stranger 安裝
- 你的 rules 都很短、改動頻率低 — 直接 git submodule / npm package 即可，中央倉的 propagate + dirty handling 對你 overhead 太高

## 雙路徑導引

### Path A：[重型範本](docs/QUICK_START_FULL.md)

保留我們散播的 39 條 rules + 23 個 skills 當示範，加入自家 consumer，跑 propagate。

**最快 15 分鐘**從 zero 到第一次成功散播。適合：

- 想參考一套已在 production 跑過的基線
- 不介意先看完示範後再決定哪些要保留

```bash
git clone https://github.com/YuDefine/clade-template
cd clade-template
# 詳細步驟見 docs/QUICK_START_FULL.md
```

### Path B：[乾淨起手](docs/QUICK_START_CLEAN.md)

砍掉所有示範內容，從空骨架開始寫自己的 rules / skills。

**最快 30 分鐘**有第一條自家 rule 散播到 consumer。適合：

- 你的規則風格跟示範差異大
- 你想要絕對乾淨的起點，避免無意間繼承我們的偏好
- 你已經有現成 rules / skills，只需要 infrastructure

```bash
git clone https://github.com/YuDefine/clade-template
cd clade-template
node bin/strip-to-clean.mjs --dry-run    # 先看會砍什麼
node bin/strip-to-clean.mjs              # 實砍
# 詳細步驟見 docs/QUICK_START_CLEAN.md
```

## 30 秒理解 `hub.json`

每個 consumer 的 `.claude/hub.json` 是它跟中央倉的契約：

```json
{
  "$schema": "../../clade-template/manifest.schema.json",
  "version": "0.1.0",
  "modules": {
    "framework": "nuxt",
    "runtime": "cf-workers",
    "auth": "better-auth"
  },
  "localHooks": ["custom-prebuild.sh"]
}
```

- **`version`**：consumer 對齊到的中央倉版本（semver）
- **`modules`**：consumer 宣告自家用哪些 module variant，中央倉據此決定散播哪些 plugin / rule
- **`localHooks`**：consumer 自家持有的 `.claude/hooks/*.sh` 白名單

每次跑 `pnpm propagate`，中央倉會 bump `version` 並寫入投影層。

完整 schema 在 [`manifest.schema.json`](./manifest.schema.json)。

## 結構樹

```
clade-template/
├── scripts/                  # 散播 / 同步 / 版本化機制
│   ├── publish.mjs           # semver bump + tag
│   ├── propagate.mjs         # 散播到 consumer + dirty 處理 + sanitization
│   ├── sync-rules.mjs        # rules/commands/agents 投影 + LOCKED banner
│   ├── sync-plugins.mjs      # plugin marketplace 同步
│   ├── sync-vendor.mjs       # vendor/ 散播
│   ├── _validate-manifests.mjs   # CI 用 schema 驗證
│   └── lib/                  # 共用 helpers
│       ├── consumer-detect.mjs
│       ├── sanitization-governance.mjs
│       ├── plugin-sync.mjs
│       └── ...
├── bin/
│   ├── strip-to-clean.mjs    # Path B 砍光示範
│   └── audit-template-leak.mjs   # CI 守住公開散播 sanitization 不退步
├── rules/
│   └── core/                 # 所有 consumer 必收的 rules（39 條示範）
├── plugins/
│   └── hub-core/             # 預設 plugin
│       ├── .claude-plugin/plugin.json
│       └── skills/           # 23 個示範 skills
├── vendor/
│   ├── oxc-shared/           # oxlint + oxfmt baseline preset
│   └── scripts/              # claim-helper / locked-projection 等
├── registry/
│   └── consumers.schema.json # consumer 註冊表 schema
├── test/                     # node:test
├── docs/                     # 教學文件
├── manifest.schema.json      # consumer hub.json schema
└── package.json
```

每個目錄頂層的 `README.md` 或檔案頂部 docstring 寫了該層職責，可邊讀 source 邊理解。

## npm scripts

```bash
pnpm test               # node --test test/
pnpm validate:manifest  # 驗 manifest 結構（marketplace.json + plugin.json + schema）
pnpm audit:leak         # 公開散播 sanitization 守門（CI gating）
pnpm publish:patch      # bump patch + tag（未 push，自己 git push）
pnpm publish:minor      # bump minor + tag
pnpm publish:major      # bump major + tag
pnpm propagate:dry      # 散播 dry-run，看會做什麼
pnpm propagate          # 實際散播到 consumers.local 列出的每個 consumer
pnpm strip:to-clean     # Path B：砍光示範 rules / skills，從空骨架起手
```

詳細 flag 見每個 script 頂部 docstring（`node scripts/propagate.mjs --help` 之類）。

## 後續閱讀

按閱讀順序：

1. [docs/QUICK_START_FULL.md](docs/QUICK_START_FULL.md) — Path A：保留示範、加 consumer、跑 propagate
2. [docs/QUICK_START_CLEAN.md](docs/QUICK_START_CLEAN.md) — Path B：砍光示範、寫自己的 rules
3. [ARCHITECTURE.md](./ARCHITECTURE.md) — 投影層治理、orphan detection、stash ceremony、sanitization 多層防護、improvement-loop 設計理念

如果要深入運作機制，直接讀 source：每個 script 頂部都有完整 docstring 說明設計意圖與失敗模式。

- `scripts/propagate.mjs` — propagate flow 全圖 + dirty handling + flow=main/pr/auto-commit 分流
- `scripts/sync-rules.mjs` — 投影邏輯 + banner injection + orphan detection
- `scripts/lib/sanitization-governance.mjs` — 公開散播 redaction（marker strip / name redact / personal redact）
- `bin/audit-template-leak.mjs` — CI 守住 sanitization 不退步的 grep 機制

## Contribution

這是 OSS template，歡迎 issue / PR 改進 infrastructure 層（scripts / lib / schema / docs / tests）。

**不接受**：

- 把你自家 rules / skills 加進 `rules/core/` 或 `plugins/hub-core/skills/`——示範內容已凍結為 v0.1.0 snapshot，你的 rules 應在你自己的 fork 維護
- 跟你個別專案需求綁定的功能（"加一個 flag 讓 propagate 跳過 X 類型的 consumer" — 多半改 `consumers.local` 自家邏輯解，不需動 infrastructure）

**歡迎**：

- Bug fix（propagate / sync-rules / sanitization 等核心 script）
- 文件改進（QUICK_START / ARCHITECTURE / docstring）
- 新 schema 欄位（如果是普遍適用、不綁特定團隊偏好的）
- 新 test case（特別是 dirty consumer / multi-worktree / sanitization edge case）

開 PR 前請跑：

```bash
pnpm test
pnpm validate:manifest
pnpm audit:leak
```

三項全綠才接 PR。

## License

MIT License — see [LICENSE](./LICENSE).

## Source 致謝

Infrastructure 抽自 [YuDefine/clade](https://github.com/YuDefine/clade)（YuDefine 私有中央倉），所有業務代號與 maintainer 個資已透過 profile-driven sanitization strip。

抽取流程：

1. 從 YuDefine/clade 跑 import script，套 sanitization profile（consumer name redact + personal literal redact + marker strip）
2. `bin/audit-template-leak.mjs` grep 殘留 forbidden token
3. 0 violations 才進 clade-template main branch

如果你在 fork 後仍想對外公開散播自家中央倉的內容，可參考 `scripts/lib/sanitization-governance.mjs` 的設計，為自家 consumer 加 `sanitization_profile`。詳見 [ARCHITECTURE.md § Sanitization profile](./ARCHITECTURE.md#sanitization-profile--公開散播路徑保護)。
