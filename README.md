# clade-template

> **Status: WIP v0.1.0** — infrastructure layer extracted from [YuDefine/clade](https://github.com/YuDefine/clade) (private). Documentation (ARCHITECTURE, QUICK_START, PITFALLS) coming in next iteration.

公開模板：自建多專案 AI 配置中央倉。把 rules / skills / hooks / vendor scripts 從**單一中央倉**散播到 **N 個 consumer 專案**，含投影層治理（LOCKED banner / chmod 444 / orphan detection / banner-aware sync）+ 版本化（semver / tag / propagate）+ 公開散播時的 sanitization layer。

## 設計理念

- **中央倉 = 標準 + 散播 + 稽核**；consumer = 業務實作。Rules / skills 在中央倉一處改、自動散播到所有 consumer。
- **投影層加 LOCKED banner + chmod 444**：consumer 端誤改會被偵測 + 下次散播覆蓋。
- **Sanitization profile-driven**：consumer 在 `registry/consumers.json` 自帶 `sanitization_profile`，公開散播路徑（open-source mirror / starter）自動 strip 業務代號 + maintainer 個人資料。

## 兩條使用路徑

```
┌─ Path A: 重型範本 ────────────────────────────────────┐
│ git clone https://github.com/YuDefine/clade-template │
│ cd clade-template                                    │
│ # 直接拿到完整去敏感化版的 rules / plugins / skills    │
│ # 改 registry/consumers.json 加自己的 consumer       │
│ # node scripts/publish.mjs patch                     │
│ # node scripts/propagate.mjs                         │
└──────────────────────────────────────────────────────┘

┌─ Path B: 乾淨起手 ────────────────────────────────────┐
│ git clone https://github.com/YuDefine/clade-template │
│ cd clade-template                                    │
│ node bin/strip-to-clean.mjs   # 砍光 rules + plugins │
│ # 從空骨架開始寫自己的 rules / skills                  │
│ # 同上 publish + propagate                           │
└──────────────────────────────────────────────────────┘
```

## 結構

```
clade-template/
├── scripts/              # 散播/同步/版本化機制
│   ├── publish.mjs       # semver bump + tag
│   ├── propagate.mjs     # 散播到 consumer + dirty 處理 + sanitization
│   ├── sync-rules.mjs    # rules/commands/agents 投影 + LOCKED banner
│   ├── sync-plugins.mjs  # plugin marketplace 同步
│   ├── sync-vendor.mjs   # vendor/ 散播
│   ├── lib/              # 共用 helpers (consumer-detect / sanitization-governance / etc)
│   └── ...
├── vendor/
│   ├── oxc-shared/       # oxlint + oxfmt baseline preset
│   └── scripts/          # claim-helper / locked-projection
├── registry/
│   └── consumers.schema.json  # consumer 註冊表 schema
├── rules/core/           # 通用 rules（WIP — 範例尚未填入）
├── plugins/hub-core/     # plugin scaffold（WIP）
├── docs/                 # 教學文件（WIP）
├── bin/                  # strip-to-clean / audit-template-leak（WIP）
├── test/                 # 單元測試
├── manifest.schema.json  # consumer hub.json schema
└── package.json
```

## 來源 + 版權

infrastructure 抽自 [YuDefine/clade](https://github.com/YuDefine/clade)（YuDefine 私有），所有 YuDefine 業務代號 / maintainer 個資已 strip。MIT License。

## Roadmap (next iterations)

- [ ] Fill `rules/core/` with sanitized clade rules（53 條）
- [ ] Fill `plugins/hub-core/skills/` with sanitized skills（spectra-* / design / handoff）
- [ ] Write `bin/strip-to-clean.mjs`
- [ ] Write `bin/audit-template-leak.mjs`
- [ ] Write 5 docs: `QUICK_START_FULL.md` / `QUICK_START_CLEAN.md` / `PROPAGATE_FLOW.md` / `SANITIZATION_GUIDE.md` / `PITFALLS.md`
- [ ] Write `ARCHITECTURE.md`（投影模型 / LOCKED banner / orphan detection / stash ceremony 設計理念）
- [ ] CI workflow（`audit:leak` + tests）
- [ ] v0.1.0 公開 release
