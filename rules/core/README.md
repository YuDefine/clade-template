# rules/core/

所有 consumer 一律拉這層，無論 manifest 怎麼配。

預計搬入（從多個 consumer 已驗證為共通的部分）：

- commit.md
- handoff.md
- ux-completeness.md
- proactive-skills.md
- follow-up-register.md
- manual-review.md
- review-tiers.md
- scope-discipline.md
- screenshot-strategy.md
- testing-anti-patterns.md
- truth-layers.md
- knowledge-and-decisions.md
- work-claims.md
- error-handling.md（核心 PostgREST 錯誤碼診斷部分）
- logging.md（evlog 共通模式）
- agent-routing.md（跨 runtime / model handoff：WebSearch → Codex GPT-5.5 medium、Spectra propose A/B 分流）
- output-hygiene.md（對外輸出別夾帶 Claude 內部過程、放棄選項、被糾正的修補軌跡）

每個檔案頂部由 sync-rules.mjs 自動加 banner：

```
<!-- 🔒 LOCKED — managed by clade. Edit at ~/clade/rules/core/<file>.md -->
```

且寫入後 `chmod 444`，consumer 端嘗試本地修改會被擋。
