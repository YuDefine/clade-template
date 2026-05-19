# Sanitization guide — `sanitization_profile` 完整指南

> 給「要把中央倉散播到公開散播路徑（open-source mirror / public starter / template fork）」的維護者。涵蓋 profile 欄位、決策樹、測試模式、常見錯誤。

## 0. 為什麼需要 sanitization

中央倉內容對私有 consumer 是必要 context：
- **其他 consumer 業務代號**：rule / skill / commands 文件常用「acme 怎麼做 / wonka 怎麼做」當實例對照
- **Maintainer 個人路徑**：絕對路徑 `/Users/<me>/work/central-hub` 在 rule example 出現
- **私有 email / domain**：CODEOWNERS / 維護者 email 在 metadata 出現
- **事故敘事段落**：「2026-05-12 acme 凌晨 3 點 P0：DB partition full → ...」記錄踩坑 KB

對**公開散播路徑**（你 fork clade-template 後做的 public mirror、open-source starter scaffold）以上全是洩漏：揭露 client 名單、個人路徑曝光、私有事故公開。

**解法**：consumer 在 `registry/consumers.json` 自帶 `sanitization_profile`，`propagate.mjs` 偵測到後對所有投影檔（`.claude/`、`.codex/`、`.agents/`、`AGENTS.md`）套 sanitization 再寫入 consumer worktree。

私有 consumer 不寫 profile → 完全 no-op，效能無感。

---

## 1. Profile 完整 schema

定義在 [`../registry/consumers.schema.json`](../registry/consumers.schema.json) 的 `sanitization_profile` block。範例：

```json
{
  "consumer_id": "public-mirror",
  "repo_id": "your-org/public-config-mirror",
  "role": "consumer",
  "projection_paths": { "rules": ".claude/rules" },
  "standard_completeness_columns": [],
  "sanitization_profile": {
    "consumer_name_map": {
      "acme-corp-frontend": "<consumer-a>",
      "acme-frontend":      "<consumer-a>",
      "acme":               "<consumer-a>",
      "beta-platform":      "<consumer-b>",
      "wonka-industries":   "<client-w>"
    },
    "personal_redactions": {
      "/Users/jane/.local/bin/":           "<HOME>/.local/bin/",
      "/Users/jane/work/central-hub":      "<central-hub-repo>",
      "/Users/jane/work/":                 "<work>/",
      "/Users/jane/":                      "~/",
      "jane.doe@example.com":              "<maintainer-email>",
      "example.com":                       "<maintainer-domain>"
    },
    "strip_marker_prefix": "public",
    "forbidden_tokens": ["INTERNAL_SECRET_KEY"]
  }
}
```

四個欄位各有獨立角色，下面逐一拆解。

---

## 2. `consumer_name_map` — 其他 consumer 業務代號

```json
"consumer_name_map": {
  "acme-corp-frontend": "<consumer-a>",
  "acme-frontend":      "<consumer-a>",
  "acme":               "<consumer-a>"
}
```

### 語意

每對 key → value 都是 **word-boundary 正規表達式取代**。實作見 `scripts/lib/sanitization-governance.mjs:41` 的 `buildConsumerNamePatterns`：

```js
new RegExp(`\\b${escapeRegex(token)}\\b`, 'g')
```

`\b` word boundary 保證：
- ✅ 取代獨立詞：`acme deploy` → `<consumer-a> deploy`
- ✅ 取代 table cell：`| acme | green |` → `| <consumer-a> | green |`
- ✅ 取代 inline code：`` `acme` `` → `` `<consumer-a>` ``
- ❌ 不誤取代子字串：`pacemaker` 不會變 `p<consumer-a>maker`

### 長度長到短排序（critical）

`sanitization-governance.mjs:44` 強制把 keys 按字串長度排序，**長的先 match**。原因：

```json
{ "acme": "<consumer-a>", "acme-corp-frontend": "<consumer-a>" }
```

如果按 insertion order，`acme` 先 match → input `acme-corp-frontend` 變成 `<consumer-a>-corp-frontend`，後面那條長 pattern 就找不到原 token。

**正確順序**：先 match `acme-corp-frontend`（最長）→ `<consumer-a>`；再 match `acme-frontend`（中）→ 已被取代不再 match；最後 match `acme`（最短）→ 處理 standalone 殘留。

實際範例（test/sanitization-governance.test.mjs 範例）：

| Input | Output |
| --- | --- |
| `acme-corp-frontend deploy needs acme baseline` | `<consumer-a> deploy needs <consumer-a> baseline` |
| `Use \`acme\` as the short alias` | `Use \`<consumer-a>\` as the short alias` |
| `wonka-industries 是合作客戶` | `<client-w> 是合作客戶` |

### Prefix collision 避免

假設你有兩個 consumer：`wonka-frontend` 和 `wonka-frontend-edge`。如果只寫：

```json
{
  "wonka-frontend":      "<consumer-a>",
  "wonka-frontend-edge": "<consumer-b>"
}
```

長度長到短排序會優先 match `wonka-frontend-edge` → `<consumer-b>` ✓
然後 match `wonka-frontend` → 已被吃掉的部分不 match，剩下獨立 `wonka-frontend` → `<consumer-a>` ✓

正確。但如果你寫反：

```json
{
  "wonka": "<client-w>",
  "wonka-frontend": "<consumer-a>"
}
```

長排序：`wonka-frontend` 先 → 取代成 `<consumer-a>`；`wonka` 後 → 處理殘留。仍正確。

**反例**：如果排序錯（按 insertion order）`wonka` 先 → `<client-w>-frontend` → 後面 `wonka-frontend` 完全找不到 → 結果錯。所以 sort 是 critical invariant，不要改實作。

---

## 3. `personal_redactions` — 字面取代

```json
"personal_redactions": {
  "/Users/jane/.local/bin/":      "<HOME>/.local/bin/",
  "/Users/jane/work/central-hub": "<central-hub-repo>",
  "/Users/jane/work/":            "<work>/",
  "/Users/jane/":                 "~/",
  "jane.doe@example.com":         "<maintainer-email>",
  "example.com":                  "<maintainer-domain>"
}
```

### 語意

每對 needle → replacement 是**字面 string 取代**（`split(needle).join(replacement)`），**不是** regex。實作見 `sanitization-governance.mjs:136`：

```js
output = output.split(needle).join(replacement)
```

為什麼用 literal 而非 regex：路徑常含 `.` / `/` 等正規 metacharacter，逐條 escape 太麻煩；個人識別字串 anyway 是字面。

### 長度長到短排序

跟 `consumer_name_map` 同理。範例衝突：

```json
{
  "/Users/jane/":                 "~/",
  "/Users/jane/work/central-hub": "<central-hub-repo>"
}
```

長排序確保 `/Users/jane/work/central-hub/scripts/publish.mjs` 先 match 長 needle → `<central-hub-repo>/scripts/publish.mjs`，避免短 needle 先吃成 `~/work/central-hub/scripts/publish.mjs`（contextual meaning lost）。

### Email 先於 bare domain

```json
{
  "jane.doe@example.com": "<maintainer-email>",
  "example.com":          "<maintainer-domain>"
}
```

長排序保證 `jane.doe@example.com` 先 match → `<maintainer-email>`；獨立 `example.com` 殘留 → `<maintainer-domain>`。如果反過來，`example.com` 先 match → `jane.doe@<maintainer-domain>`（個人 email 識別性沒清掉）。

---

## 4. `strip_marker_prefix` — 區塊整段移除

```json
"strip_marker_prefix": "public"
```

啟用後，clade source 中以 HTML comment marker 包起來的區塊整段移除：

```markdown
公開可看的段落

<!-- public:strip-begin -->
私有事故敘事：2026-05-12 acme 凌晨 3 點 P0...
具體 incident URL: https://wonka-industries.atlassian.net/browse/INC-1234
原因 + fix + lesson...
<!-- public:strip-end -->

另一個公開段落
```

Sanitize 後（profile 有 `strip_marker_prefix: "public"`）：

```markdown
公開可看的段落

另一個公開段落
```

### 為什麼用 HTML comment

1. **Markdown viewer 透明**：GitHub / VSCode preview / IDE markdown render 都把 `<!-- ... -->` 當註解隱藏，私有 consumer 看 rule / skill 文件不會看到一堆 marker 雜訊
2. **不破壞語法**：放在 code block 外不影響 markdown 結構；放在 heading 之間不影響 TOC 生成
3. **Prefix 可自訂**：你的 fork 可用 `"strip_marker_prefix": "internal"` / `"oss-mirror"` 等，避免跟其他 fork 撞 marker

### Regex 實作

`sanitization-governance.mjs:75`：

```js
new RegExp(
  `[ \\t]*<!-- ${escapedPrefix}:strip-begin -->[\\s\\S]*?<!-- ${escapedPrefix}:strip-end -->[ \\t]*\\r?\\n?`,
  'g',
)
```

- `[\s\S]*?` non-greedy multi-line 配對（避免跨多個 begin/end pair 配錯）
- 前後吃掉行首 tab/space 與行尾 `\r?\n`，避免留下空行 gap

### Unbalanced 偵測

`sanitization-governance.mjs:119`：

```js
const beginCount = countOccurrences(output, stripMarker.begin)
const endCount = countOccurrences(output, stripMarker.end)
if (beginCount !== endCount) {
  warnings.push(`unbalanced ${prefix} strip markers: N begin vs M end (skipping marker strip)`)
}
```

如果 begin / end 數量不對等：
- **不**做任何 marker strip（避免吃掉太多或太少）
- Emit warning 帶具體 count
- 後續 consumer name / personal redact 仍照跑

修法：在 clade source 端找到沒收尾的 begin marker 補上對應 end，重跑 propagate。

---

## 5. `forbidden_tokens` — 額外 assertion list

```json
"forbidden_tokens": ["INTERNAL_SECRET_KEY", "wonka-internal-jira-board"]
```

`detectForbiddenTokens`（`sanitization-governance.mjs:161`）在 sanitize 後 grep 投影檔，命中任何 token → stderr warn。

### 用途

Catch `consumer_name_map` / `personal_redactions` 漏掉的變體：

- **Case-folded**：你 map 了 `Acme`，但 source 用 `acme`/`ACME` → 補進 `forbidden_tokens` 確保 audit 殘留時看得到
- **Hyphenated**：你 map 了 `wonka industries`，但 source 用 `wonka-industries` → 補進 forbidden 抓殘留
- **特定 SECRET 名稱**：「絕對不該出現在公開散播」的 token 名，例如 `INTERNAL_API_KEY` / `PROD_DB_PASSWORD_VARNAME`

注意：`forbidden_tokens` **只 detect 不 redact**。如果你也要它被取代，加進 `consumer_name_map`（如果是業務代號）或 `personal_redactions`（如果是字面字串）。

---

## 6. 套用順序

`sanitizeText`（`sanitization-governance.mjs:104`）依序對前一階輸出作用：

```
1. Marker strip  ← 先去掉整段，避免後續 redact 把要被刪的內容也 redact
2. Consumer name regex  ← word-boundary regex
3. Personal literal redact  ← 字面取代
4. Post-sanitize self-check  ← detectForbiddenTokens grep 殘留
```

**為什麼這個順序**：

- Marker 必須最先 — 如果先 redact 再 strip，redact 過的內容仍會被 strip 掉（無傷），但如果先 strip 範圍裡含未 redact 的「Tasks for next iteration: jane.doe@example.com」，redact 後 marker 內變成「Tasks for next iteration: <maintainer-email>」，然後 strip 移除整段。沒影響結果但浪費 CPU。
- Consumer name 在 personal 之前 — consumer 代號常出現在 path（`/Users/jane/work/acme/...`），先 redact consumer name 後 path 才好寫成乾淨 `<work>/<consumer-a>/...` regex 不重疊

實際 idempotent test（test/sanitization-governance.test.mjs:153）：

```js
const first = sanitizeText(input, { profile })
const second = sanitizeText(first.output, { profile })
assert.equal(second.changed, false)  // 第二次 no-op
```

跑兩次結果不變，代表 sanitize rules 設計沒有循環依賴。

---

## 7. 在 clade source 加 strip marker

當你想在 rule / skill / cookbook 加「私有事故段落」但又要 public mirror 看不到：

```markdown
# Some rule title

## Public section

A. 規約：X 必須 Y...

<!-- public:strip-begin -->

### 私有事故 reference

- 2026-05-12 acme P0: ...
- 2026-05-08 wonka-industries incident: ...

<!-- public:strip-end -->

## More public section

更多規約...
```

注意：

1. **Marker 前後留空行**：避免 markdown render 把它跟前後段黏起來（不影響 strip 結果，影響私有 viewer 閱讀）
2. **Begin / End 必須對等**：每個 begin 都要有對應 end，否則 unbalanced warning
3. **不要嵌套**：marker 不支援巢狀（regex 是 non-greedy 配最近的 end）
4. **單一 prefix**：你的 fork 全 repo 統一一個 prefix。混用 `public` / `internal` / `oss-mirror` 會混亂

---

## 8. 怎麼決定要 redact 什麼（決策樹）

```
要加 redact 的東西 → 屬於哪一類？

├─ 其他 consumer 的業務代號 / 公司名 / 客戶名
│  → consumer_name_map
│  → 列出所有變體（hyphenated、短 alias、長 official name）
│
├─ 我（maintainer）的個人識別
│  ├─ 絕對路徑 → personal_redactions
│  ├─ Email → personal_redactions（一定要在 bare domain 之前）
│  ├─ Bare domain → personal_redactions
│  ├─ 私有 GitHub repo URL → personal_redactions
│  └─ 私有 Slack workspace URL → personal_redactions
│
├─ 整段內部敘事 / incident / KB / postmortem
│  → strip_marker_prefix
│  → 在 clade source 用 <!-- {prefix}:strip-begin --> ... <!-- {prefix}:strip-end --> 包起來
│
├─ 第三方私有 service 名稱（內部用的 SaaS / 工具）
│  → consumer_name_map 或 personal_redactions
│  → 看是否是「業務代號」（前者）還是「字面字串」（後者）
│
└─ 「絕對不該出現」的 SECRET 名稱 / API key 變數
   → forbidden_tokens（assertion 用，補強 audit）
   → 同時也該進 consumer_name_map / personal_redactions 確保被 redact
```

---

## 9. Workflow — 改 profile → propagate → audit

```bash
# 1. 改 registry/consumers.json profile
$EDITOR registry/consumers.json

# 2. 驗 schema
node scripts/_validate-manifests.mjs

# 3. dry-run 看 propagate 會對哪些檔做哪些事
node scripts/propagate.mjs --dry-run

# 4. 實際 propagate（會印 sanitize 統計 + warning）
node scripts/propagate.mjs

# 5. 跑 audit 確認 0 leak
node bin/audit-template-leak.mjs

# 6. 進 public-mirror consumer 確認投影內容
cd /path/to/public-mirror
grep -r "acme\|wonka\|jane.doe" .claude/ .codex/ .agents/   # 預期 0 hit
git add -A && git commit
```

`propagate.mjs` sanitize step 印的統計範例：

```
  ▸ consumer-sanitize hub-state files
    47 sanitized / 12 skipped / 89 total
```

`12 skipped` = `.hub-state.json` 列了但檔案不存在（罕見 — 中間有人手動刪過）。

Stderr warning 範例：

```
  ⚠ consumer-sanitize: rules/oops.md: unbalanced public strip markers: 3 begin vs 2 end (skipping marker strip; fix markers in source)
  ⚠ consumer-sanitize: skills/handoff/SKILL.md: residual forbidden tokens after sanitize: wonka-internal (review sanitization rules)
```

第一條 → 去 clade source `rules/oops.md` 找漏的 end marker 補
第二條 → 補進 `consumer_name_map` 或 `personal_redactions`

---

## 10. 自家 audit script

`bin/audit-template-leak.mjs` 是 clade-template 內建的 leak audit，掃所有 file 對 hardcoded forbidden token list。Fork 後你應該擴充：

```js
// bin/audit-template-leak.mjs
const FORBIDDEN_PATTERNS = [
  // 既有（你 fork 時保留）
  { label: 'acme-corp', pattern: /\bacme-corp\b/ },
  { label: 'wonka-industries', pattern: /\bwonka-industries\b/ },
  // 加你自家的
  { label: 'your-private-client-x', pattern: /\byour-private-client-x\b/ },
  { label: 'your-internal-jira', pattern: /jira\.internal\.your-domain\.com/ },
]
```

跟 `forbidden_tokens` 的差別：
- `forbidden_tokens`（在 `sanitization_profile`）只 detect 在 sanitize 後當下 warn
- `audit-template-leak.mjs` 是 CI guard — 跑在每個 PR / merge，全 repo 掃，防止 maintainer 從別處複製貼上沒過 sanitization 的內容

兩層配合：sanitize step warn 早期 surface；audit script 是 final gate。

---

## 11. 為自家 sanitization rules 寫 unit test

範本見 [`../test/sanitization-governance.test.mjs`](../test/sanitization-governance.test.mjs)。9 個範例涵蓋：

1. consumer name redaction 在 prose / table / inline code + 長排序
2. personal literal 長排序（path / email / domain）
3. marker strip multi-block 平衡
4. marker strip unbalanced 警告
5. profile null short-circuit
6. profile 省略 default no-op
7. detectForbiddenTokens 跨三類找殘留
8. detectForbiddenTokens clean text 空 return
9. sanitizeText 第二次跑 idempotent
10. profile 缺 strip_marker_prefix 仍跑 name + personal redact

加自家 test：

```js
// test/your-profile.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeText, detectForbiddenTokens } from '../scripts/lib/sanitization-governance.mjs'

const MY_PROFILE = {
  consumer_name_map: {
    'your-client-x': '<client-x>',
    'your-client-x-edge': '<client-x>',  // long alias first via sort
  },
  personal_redactions: {
    '/Users/me/': '~/',
    'me@your-domain.com': '<maintainer-email>',
  },
  strip_marker_prefix: 'oss',
  forbidden_tokens: ['INTERNAL_TOKEN'],
}

test('your-client-x alias 不會被短名吃掉', () => {
  const input = 'your-client-x-edge deploy includes your-client-x baseline'
  const { output } = sanitizeText(input, { profile: MY_PROFILE })
  assert.match(output, /<client-x> deploy includes <client-x> baseline/)
  assert.equal(output.includes('your-client-x'), false)
})

test('marker strip 跟 redact 正確順序', () => {
  const input = `keep
<!-- oss:strip-begin -->
private: your-client-x incident at me@your-domain.com
<!-- oss:strip-end -->
also keep`
  const { output } = sanitizeText(input, { profile: MY_PROFILE })
  assert.equal(output.includes('private'), false)
  assert.equal(output.includes('your-client-x'), false)
  assert.match(output, /keep\nalso keep/)
})

test('forbidden_tokens 偵測 case-folded 變體沒 redact 時的 leak', () => {
  const input = 'still has YOUR-CLIENT-X uppercase and INTERNAL_TOKEN'
  const hits = detectForbiddenTokens(input, { profile: MY_PROFILE })
  // YOUR-CLIENT-X 沒在 map 內（map 是 lowercase），所以 redact 不到 — 但 forbidden_tokens 沒列 YOUR-CLIENT-X，所以不報
  assert.ok(hits.includes('INTERNAL_TOKEN'))
  assert.equal(hits.includes('YOUR-CLIENT-X'), false)
  // → 補強：把 YOUR-CLIENT-X 加進 consumer_name_map 或 forbidden_tokens
})
```

跑 test：

```bash
node --test test/
```

---

## 12. Common mistakes

### 12.1 短 token 先列、長 token 後列

**症狀**：長 token 完全沒被取代，audit 殘留警告。

**Root cause**：以為 JSON object key 順序是 evaluation 順序。實際 `sanitization-governance.mjs` 強制長排序，所以結果跟 insertion 無關 — 但如果你**自己**寫額外 pre/post-processing 沒做長排序，就會踩到。

**修法**：相信 lib 的 sort；不要自己寫 sanitization wrapper 而不 sort。

### 12.2 Bare domain 列在 email 之前

```json
{
  "example.com":           "<domain>",
  "jane.doe@example.com":  "<email>"
}
```

**症狀**：email 變成 `jane.doe@<domain>` 而非 `<email>`，個人識別性沒清掉。

**Root cause**：依賴 lib 的長排序 — 實際上 `jane.doe@example.com` 較長會先 match，所以正確。**但**如果你看到結果錯，代表 lib 排序壞了 — 跑 unit test 確認：

```js
test('email 必先於 domain', () => {
  const profile = {
    personal_redactions: {
      'example.com': '<domain>',
      'jane@example.com': '<email>',
    }
  }
  const { output } = sanitizeText('jane@example.com', { profile })
  assert.match(output, /<email>/)
  assert.equal(output.includes('@<domain>'), false)
})
```

### 12.3 Marker prefix 寫錯

```markdown
<!-- public-strip-begin -->     ← 錯：應該是 colon
<!-- public:srtip-begin -->     ← 錯：typo
<!-- public:strip-start -->     ← 錯：應該是 begin
```

**症狀**：marker 不被 strip，整段私有內容寫進公開投影。

**修法**：
- 統一用 snippet template（你的 IDE / VSCode snippet）
- 在 pre-commit 加 lint：`grep -r '<!-- public:' clade-source/` 出現的 token 必須只在 `{begin,end}` 兩種

### 12.4 忘了 `forbidden_tokens`

**症狀**：sanitize 跑完看似乾淨，但其實 `consumer_name_map` 漏了 hyphenated 變體，公開投影帶私有 token。

**修法**：對「絕對不該出現」的 token 同時：
1. 列進 `consumer_name_map`（標準變體）
2. 列進 `forbidden_tokens`（含 case-folded / hyphenated / underscore 變體 — 即使不 redact，也要 detect）

### 12.5 Sanitize 跑了但 `.agents/` / `.codex/` 還有殘留

**Root cause**：你不小心在 sync-to-agents **之後**重跑 sync-rules（會覆蓋已 sanitize 的 `.claude/`），或誤改了 `runConsumerSync` 順序。

**修法**：確認 `propagate.mjs` 順序仍是

```
sync-rules → sync-vendor → [sanitize] → sync-to-agents
```

`sanitize` 必須在 `sync-to-agents` 之前，這樣 sync-to-agents 讀已 sanitize 的 `.claude/` 投影到 `.agents/.codex/`。

### 12.6 改 profile 後沒重跑 propagate

**症狀**：profile 加了新 entry，但 consumer 投影檔還是舊內容。

**Root cause**：sanitize 是 propagate-time 行為，不是 read-time。改完 profile 必須跑：

```bash
node scripts/propagate.mjs
```

或單跑某 consumer：

```bash
# 改 consumers.local 只留要測的那條，propagate 後再恢復
```

### 12.7 把私有 consumer 設了 sanitization_profile

**症狀**：私有 consumer 的 rule / skill 看到 `<consumer-a>` / `<maintainer-email>` 等 placeholder，看不到真實資訊。

**Root cause**：sanitization_profile 是「opt-in for public mirror」用的，私有 consumer **不該**設。

**修法**：刪掉私有 consumer 的 `sanitization_profile` block 重跑 propagate。Lib 看 profile === null 直接 short-circuit no-op。

---

## 13. Schema 驗證

每次改 profile 後跑：

```bash
node scripts/_validate-manifests.mjs
```

會驗：
- `consumers.json` 結構符合 `consumers.schema.json`
- `sanitization_profile.consumer_name_map` 是 object（不是 array）
- `sanitization_profile.strip_marker_prefix` 是 non-empty string
- `sanitization_profile.forbidden_tokens` 是 array of string

Schema 阻擋拼錯欄位（例如 `strip_markers_prefix` 多 `s`），減少 silent no-op 風險。

---

## 14. 完整 example：fork 後加自家 profile

假設你 fork clade-template 做 `your-org/public-config-mirror`，想對外公開但藏掉公司業務代號 `acme-frontend` / `wonka-platform`、個人 email、跟一個內部 jira mention。步驟：

```bash
# 1. clone
git clone https://github.com/your-org/public-config-mirror
cd public-config-mirror

# 2. 編 registry/consumers.json 加自家 entry
cat > /tmp/entry.json << 'EOF'
{
  "consumer_id": "public-mirror",
  "repo_id": "your-org/public-config-mirror",
  "role": "consumer",
  "projection_paths": { "rules": ".claude/rules" },
  "standard_completeness_columns": [],
  "sanitization_profile": {
    "consumer_name_map": {
      "acme-frontend": "<consumer-a>",
      "acme":          "<consumer-a>",
      "wonka-platform":"<consumer-b>",
      "wonka":         "<consumer-b>"
    },
    "personal_redactions": {
      "/Users/jane/work/central-hub": "<central-hub-repo>",
      "/Users/jane/":                 "~/",
      "jane.doe@your-org.com":        "<maintainer-email>",
      "your-org.com":                 "<maintainer-domain>"
    },
    "strip_marker_prefix": "public",
    "forbidden_tokens": ["INTERNAL_JIRA", "PROD_DB_URL_VAR"]
  }
}
EOF

# 3. 把 entry 寫進 registry/consumers.json（手動 merge 進 consumers array）
$EDITOR registry/consumers.json

# 4. consumers.local 加自家 consumer 路徑
echo "/Users/jane/work/public-config-mirror flow=auto-commit" >> consumers.local

# 5. 在 clade source 用 marker 包私有事故段落
# 例：rules/oops.md 裡 wrap 不想公開的 incident reference
$EDITOR rules/oops.md   # 加 <!-- public:strip-begin --> ... <!-- public:strip-end -->

# 6. dry-run + 實跑
node scripts/_validate-manifests.mjs
node scripts/propagate.mjs --dry-run
node scripts/propagate.mjs

# 7. audit 確認 0 leak
node bin/audit-template-leak.mjs

# 8. 進 public-mirror 確認
cd /Users/jane/work/public-config-mirror
grep -r 'acme\|wonka\|jane.doe' .claude/ .codex/ .agents/   # 預期空
git push
```

---

## 延伸閱讀

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — 中央倉設計理念全圖
- [`./PROPAGATE_FLOW.md`](./PROPAGATE_FLOW.md) — sanitize 在 propagate 流程的位置
- [`./PITFALLS.md`](./PITFALLS.md) — 含 sanitization 相關 pitfalls
- Source: [`../scripts/lib/sanitization-governance.mjs`](../scripts/lib/sanitization-governance.mjs)（核心邏輯）
- Source: [`../scripts/lib/consumer-detect.mjs`](../scripts/lib/consumer-detect.mjs) `getConsumerSanitizationProfile`（profile lookup driver）
- Schema: [`../registry/consumers.schema.json`](../registry/consumers.schema.json#L78) `sanitization_profile` block
- Tests: [`../test/sanitization-governance.test.mjs`](../test/sanitization-governance.test.mjs)（9 個範例 + 邊界 case）
