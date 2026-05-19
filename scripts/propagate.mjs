#!/usr/bin/env node

/**
 * propagate.mjs — 中央倉版本散播到所有 consumer
 *
 * 流程：
 *   1. 讀 consumers.local（每行一個 consumer 絕對路徑，可選跟 key=value 設定）
 *   2. 讀中央倉當前版本（marketplace.json metadata.version）
 *   3. 對每個 consumer 依 flow 設定分流（預設 flow=main）：
 *
 * 每個 consumer 的單次 commit 都包含完整套件（同步原子化）：
 *   1. .claude/hub.json 版本 bump
 *   2. sync-rules.mjs 拉新的 rules/skills/scripts（在 consumer cwd 跑）
 *   3. sync-to-agents.mjs 重投影 .agents/ .codex/ AGENTS.md（在 consumer cwd 跑；不存在則略過）
 *   4. git add -A && commit → push（main flow）/ 切回 base（pr flow）
 *
 * Flow 分流：
 *   flow=main（預設）— 直接 push main
 *     - 假設使用者已切到 main（或想 push 的 branch）
 *     - clean: 寫 hub.json → sync → commit on current branch → push origin <current>
 *     - dirty: 寫 hub.json → sync → stage（不 commit/push），user 自行 commit（見下方 dirty 處理）
 *     - 不開 PR；單純散播
 *   flow=pr — GitHub Flow（開 PR）
 *     - 固定使用單一 branch `clade-sync`（不再每版本一條，避免累積孤兒 branch）
 *     - 不存在 → 從進來時的 current branch 開
 *     - 已存在 → checkout 後 reset --hard 回 current branch（丟舊 bump commit，內容已過時）
 *     - 寫 hub.json → sync → commit → 切回原 branch
 *     - 印「請 git push --force-with-lease + open/refresh PR」訊息（不自動 push）
 *     - 同一個 PR 可重複 force-push 升版本，review history 集中在一條 thread
 *   flow=auto-commit — 自動 commit + push（給 starter template / read-only consumer）
 *     - 不 stash、不 unstash — 預期 worktree 完全 clean（無 user WIP）
 *     - reset clade-managed dirty（plumbing + LOCKED 投影檔）；其他 dirty abort + skip
 *     - 寫 hub.json → sync → git add -A → commit → push origin <current>
 *     - 適用：starter template / 純投影 repo；給 active dev consumer 用會吞掉 user review
 *
 * consumers.local 格式：
 *   <absolute-path>[ flow=main|pr]
 *   範例：
 *     /path/to/consumer            # flow 預設 main
 *     /path/to/team-consumer flow=pr
 *
 * Working tree dirty 處理（main flow）：
 *   - 預設行為：dirty 仍要把投影層 + plugin 拉到最新，但**不**強制 commit/push。
 *     1) auto-stash user WIP（`git stash push -u -m clade-propagate-v<X>-<ts>`）
 *     2) 寫 hub.json + sync-rules + sync-to-agents
 *     3) `git add -A` → 投影變更進 staged 區
 *     4) **不 commit、不 push** → 結果狀態為 `bumped-local`
 *     5) `git stash pop` 把 user WIP 拉回 unstaged 區
 *     最終：staged = clade 投影更新；unstaged = user WIP，乾淨分離；user 自行 commit。
 *   - stash 失敗的 fallback：直接把投影寫進 dirty working tree（不 stage、不 commit）
 *     → user WIP 與 clade 變更混在 unstaged，git status 自行區分。仍算 `bumped-local`。
 *   - Pop 衝突仍保留 stash 不阻擋 propagate；提示使用者手動解。
 *   - propagate 結束時自動 prune 過期 `clade-propagate-*` stash（時間戳早於本次 propagate 起點），
 *     避免 pop 失敗殘留持續累積。--keep-stale-stashes 改回純警示不 drop。
 *     Drop 後 ~30 天內仍可由 `git fsck --lost-found` 救回。
 *   - `--no-stash` 改回舊行為（dirty 直接 skip 該 consumer）。
 *   - `--mix-dirty` 主動走 stashless fallback：不 stash、寫投影到 dirty working tree、
 *     **不 stage、不 commit、不 push**。user WIP 與 clade 投影更新混在 unstaged，
 *     user 自行用 /commit 流程一起 commit（適用「我等等本來就要在那邊 /commit」的場景）。
 *     對 clean consumer 無影響（照走 commit + push）。
 *
 * Working tree dirty 處理（pr flow）：
 *   - PR flow 必須 checkout branch，dirty 無法繼續，stash 失敗就 skip（不變）。
 *
 * 模式：
 *   (default)            實際執行
 *   --dry-run            印出會做什麼但不執行
 *   --no-push            commit 但不 push（驗證/debug 用）
 *   --no-stash           dirty 時 skip 該 consumer，不 auto-stash（回到 v0.3.16 之前的行為）
 *   --mix-dirty          dirty 不 stash、寫投影到 dirty WT、不 stage 不 commit 不 push（與既有 dirty 混在 unstaged）
 *   --keep-stale-stashes 不自動 prune 過期 clade-propagate-* stash，只警示（v0.3.36 之前的行為）
 *   --branch <name>      自訂 branch 名稱（僅 flow=pr 有效；預設 clade-sync）
 *   --skip-plugins       跳過 plugin update（只散播投影層）
 *   --uninstall-orphans  偵測到 orphan plugin（installed 但 manifest 未列）時主動 uninstall
 *                        預設只警告，避免誤殺手動裝的 plugin
 *   --audit-only         不執行任何寫入，只列每個 consumer 的 plugin drift + orphan
 */

import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve as pathResolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { auditConsumerWorkflows, listVendoredActionNames } from './audit-vendor-checkout.mjs'
import { getConsumerSanitizationProfile, isStarterConsumer } from './lib/consumer-detect.mjs'
import { HUB_SCRIPTS, PRESERVE_EXISTING_SCRIPTS } from './lib/hub-scripts.mjs'
import {
  auditPluginDrift,
  findOrphanPlugins,
  formatDriftReport,
  formatOrphanReport,
  hasClaudeCli,
  uninstallOrphansForConsumer,
  updatePluginsForConsumer,
} from './lib/plugin-sync.mjs'
import { detectForbiddenTokens, sanitizeText } from './lib/sanitization-governance.mjs'
import { listVendorTargets } from './lib/vendor-targets.mjs'
import { formatClaimsSummary, readActiveClaims } from '../vendor/scripts/claim-helper.mjs'

const execFile = promisify(execFileCb)
const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')
const SYNC_RULES_SCRIPT = join(repoRoot, 'scripts', 'sync-rules.mjs')
const SYNC_VENDOR_SCRIPT = join(repoRoot, 'scripts', 'sync-vendor.mjs')
const SYNC_TO_AGENTS_SCRIPT = join(homedir(), '.claude', 'scripts', 'sync-to-agents.mjs')

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const NO_PUSH = args.includes('--no-push')
const NO_STASH = args.includes('--no-stash')
const MIX_DIRTY = args.includes('--mix-dirty')
const KEEP_STALE_STASHES = args.includes('--keep-stale-stashes')

if (NO_STASH && MIX_DIRTY) {
  fail('--no-stash 與 --mix-dirty 互斥（skip vs. write-into-dirty）')
}
const SKIP_PLUGINS = args.includes('--skip-plugins')
const AUDIT_ONLY = args.includes('--audit-only')
const UNINSTALL_ORPHANS = args.includes('--uninstall-orphans')
const branchArgIdx = args.indexOf('--branch')
const customBranch = branchArgIdx >= 0 ? args[branchArgIdx + 1] : null

/**
 * Worktree-aware preflight — propagate writes projection layers + plumbing
 * (hub.json, .hub-state.json, marketplace.json) that file watchers / IDE
 * indexers across multiple worktrees see inconsistently. Refuse running from
 * a non-main worktree and direct the operator back to the main one.
 */
function preflightWorktree() {
  let gitDir, commonDir
  try {
    gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim()
    commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim()
  } catch (e) {
    console.error(`✗ worktree preflight failed: ${e.message}`)
    process.exit(2)
  }
  const absGitDir = pathResolve(repoRoot, gitDir)
  const absCommonDir = pathResolve(repoRoot, commonDir)
  if (absGitDir === absCommonDir) return

  console.error('')
  console.error('✗ propagate.mjs refuses to run from a non-main worktree.')
  console.error(`  cwd resolves to git-dir:  ${absGitDir}`)
  console.error(`  main worktree git-dir is: ${absCommonDir}`)
  console.error('')
  console.error('  Reason: propagate writes projection layers + plumbing (hub.json,')
  console.error('  .hub-state.json, marketplace.json). Multi-worktree concurrent writes')
  console.error('  break file watchers and IDE indexers in unpredictable ways. Run')
  console.error('  propagate from the main clade worktree only.')
  console.error('')
  console.error('  cd to main worktree (typically ~/offline/clade) and retry.')
  process.exit(2)
}

async function main() {
  preflightWorktree()

  const startTimestamp = Date.now()
  const targetVersion = await readCentralVersion()
  log(`Central version: v${targetVersion}`)

  const consumers = await readConsumersLocal()
  if (consumers.length === 0) {
    log('consumers.local 為空 — 沒有 consumer 要散播')
    return
  }
  log(`Consumers: ${consumers.length}`)
  log('')

  const branchName = customBranch || 'clade-sync'

  if (AUDIT_ONLY) {
    await runAuditOnly(consumers, targetVersion)
    return
  }

  let bumped = 0,
    bumpedLocal = 0,
    skipped = 0,
    failed = 0
  const pluginSummary = [] // { consumer, updated[], failed[], skipped[] }
  const orphanSummary = [] // { consumer, orphans[], uninstalled[], uninstallFailed[] }

  for (const consumer of consumers) {
    const status = await propagateOne(
      consumer,
      targetVersion,
      branchName,
      pluginSummary,
      orphanSummary,
    )
    if (status === 'bumped') bumped++
    else if (status === 'bumped-local') bumpedLocal++
    else if (status === 'skipped') skipped++
    else failed++
  }

  log('')
  const localPart = bumpedLocal ? ` bumped-local=${bumpedLocal}` : ''
  log(`✓ propagate complete: bumped=${bumped}${localPart} skipped=${skipped} failed=${failed}`)
  if (bumpedLocal) {
    log(`  ℹ bumped-local: 投影/hub.json 已落地但因 dirty 未 commit；請進 consumer 自行 commit`)
    log(
      `     ⚠ 自家檔 commit 前必先 \`git reset HEAD\` 撤掉 propagate 的 staging，再 selective \`git add <file>\`，`,
    )
    log(
      `       否則會把中央倉投影層（.claude/hub.json / scripts/* 等）一起 commit (selective stage discipline)`,
    )
  }
  printPluginSummary(pluginSummary)
  printOrphanSummary(orphanSummary)
  await auditNoLegacyVendorPaths(consumers)
  await handleStaleStashes(consumers, {
    thresholdTimestamp: startTimestamp,
    prune: !KEEP_STALE_STASHES,
    dryRun: DRY_RUN,
  })
  await auditMcpCodebaseMemory(consumers)
  await checkDigestCadence()
  await auditLocalRuleOverrides(consumers)
  await auditBusinessActivityDrift(consumers)
  await auditCladeLocalSkillSymlinks()
}

// TD-114: clade-self `.claude/skills/<name>` 是 symlink 到 plugins/<hub-*>/skills/<name>。
// Plugin reorg（如 v1.3.122 starter sanitization 的 L2 split）移動 skill 後 symlink target
// 可能失效，且 Claude Code Skill registry 在 SessionStart 鎖死 → broken symlink 整 session
// 不可恢復。純 warn — 提醒 user 重建（不自動修，避免誤改 user 自家 symlink）。
async function auditCladeLocalSkillSymlinks() {
  log('')
  log('## clade-self .claude/skills/ symlink integrity')
  const skillsDir = join(repoRoot, '.claude', 'skills')
  if (!existsSync(skillsDir)) {
    log('  ⚠ .claude/skills/ 目錄不存在')
    return
  }
  const entries = await readdir(skillsDir)
  let broken = 0
  for (const name of entries) {
    const link = join(skillsDir, name)
    let st
    try {
      st = await lstat(link)
    } catch {
      continue
    }
    if (!st.isSymbolicLink()) continue
    const target = await readlink(link)
    const resolved = join(dirname(link), target)
    if (!existsSync(resolved)) {
      log(`  ✗ ${name}: BROKEN → ${target}`)
      broken++
    }
  }
  if (broken > 0) {
    log(
      `  ⚠ ${broken} broken symlink(s) — Skill registry SessionStart-locked，重建後需 restart Claude Code`,
    )
    log(
      `     → 補法：rm .claude/skills/<name> && ln -s ../../plugins/<hub-name>/skills/<name> .claude/skills/<name>`,
    )
    log(`     → see TD-114 + memory clade-local-plugin-skill-symlink-pattern`)
  } else if (entries.length > 0) {
    log(`  ✓ ${entries.length} entries — all symlinks resolved`)
  }
}

// TD-112: 比對 5 consumer 過去 30d non-chore commit metric vs registry business_activity manual flag。
// metric: count >= 5 → 推 active；否則 maintenance。
// 差異 → 純 warn（manual override always wins，NEVER 自動翻 flag）。
// 對齊 rules/local/improvement-loop.md § 2「Manual override 的 review 週期：綁事件」。
async function auditBusinessActivityDrift(consumers) {
  log('')
  log('## Business activity drift (commit metric vs registry manual flag)')
  let registry
  try {
    registry = JSON.parse(await readFile(join(repoRoot, 'registry', 'consumers.json'), 'utf8'))
  } catch (e) {
    log(`  ⚠ 讀 registry/consumers.json 失敗: ${e.message}`)
    return
  }
  const flagById = new Map(
    (registry.consumers ?? []).map((c) => [c.consumer_id, c.business_activity ?? 'auto']),
  )
  let drift = 0
  for (const c of consumers) {
    const parts = c.path.split('/').filter(Boolean)
    const consumerId = parts.slice(-1)[0] === 'template' ? parts.slice(-2)[0] : parts.slice(-1)[0]
    const manual = flagById.get(consumerId) ?? 'auto'
    let commitCount = 0
    try {
      const { stdout } = await execFile(
        'git',
        ['-C', c.path, 'log', '--since=30 days ago', '--pretty=format:%s'],
        { maxBuffer: 10 * 1024 * 1024 },
      )
      commitCount = stdout
        .split('\n')
        .filter((s) => s && !/^chore(\(|:|$)/.test(s))
        .filter((s) => !s.startsWith('🧹 chore')).length
    } catch {
      log(`  ⚠ ${consumerId}: git log 失敗（${c.path} 可能不通），跳過`)
      continue
    }
    const metric = commitCount >= 5 ? 'active' : 'maintenance'
    // paused 是 user 明確標的「不活但保留」狀態，metric 不論推什麼都不 warn
    // auto 是 unset default，metric 推什麼都建議明標
    if (manual === 'paused') {
      log(`  ✓ ${consumerId}: manual=paused (commit metric ${commitCount}/30d，user 明標保留)`)
      continue
    }
    if (manual === 'auto') {
      log(
        `  ⚠ ${consumerId}: manual=auto，metric 推 ${metric}（${commitCount} non-chore commits/30d） → 建議明標`,
      )
      drift++
      continue
    }
    if (manual !== metric) {
      log(
        `  ⚠ ${consumerId}: manual=${manual} 但 metric 推 ${metric}（${commitCount} non-chore commits/30d）`,
      )
      drift++
    } else {
      log(`  ✓ ${consumerId}: manual=${manual} 對齊 metric（${commitCount} non-chore commits/30d）`)
    }
  }
  if (drift > 0) {
    log(
      `  ⚠ ${drift} 個 consumer 出現 manual vs metric drift（純 warn；manual override always wins）`,
    )
    log(
      `     → 翻 registry/consumers.json business_activity field（或標 auto 等下輪 metric drift 判定）`,
    )
    log(
      `     → see: rules/local/improvement-loop.md § 2 + docs/discussions/2026-05-18-active-consumer-subset.md`,
    )
  }
}

// SWEEP-005: 掃 consumer .claude/rules/local/*.md 是否在提到 clade rules/core 時補上
// `> Overrides:` blockquote 宣告（per rules/core/local-rule-override.md）。
// 純 warn — grandfathered 檔不阻擋；evidence 累積後可重評是否要 enforce。
async function auditLocalRuleOverrides(consumers) {
  log('')
  log('## Local rule override declarations')
  let needsAttention = 0
  for (const c of consumers) {
    const parts = c.path.split('/').filter(Boolean)
    const consumerId = parts.slice(-1)[0] === 'template' ? parts.slice(-2)[0] : parts.slice(-1)[0]
    const localDir = join(c.path, '.claude', 'rules', 'local')
    if (!existsSync(localDir)) continue
    let files = []
    try {
      files = (await readdir(localDir)).filter((f) => f.endsWith('.md'))
    } catch {
      continue
    }
    if (files.length === 0) continue
    for (const f of files) {
      const p = join(localDir, f)
      const content = await readFile(p, 'utf8')
      const head = content.split('\n').slice(0, 15).join('\n')
      const hasDeclaration = /^>\s*Overrides:/m.test(head)
      const mentionsCladeCore = /clade rules\/core\/|rules\/core\/[^\s]+\.md/.test(content)
      if (mentionsCladeCore && !hasDeclaration) {
        log(`  ⚠ ${consumerId}/${f}: 提到 clade rules/core 但缺 \`> Overrides:\` 宣告`)
        needsAttention++
      }
    }
  }
  if (needsAttention > 0) {
    log(
      `  ⚠ ${needsAttention} 個 local rule 疑似 override clade core 但缺宣告（grandfathered MAY 暫緩補）`,
    )
    log(`     → 補法：在檔頭前 10 行加 \`> Overrides: clade rules/core/<path>.md § <section>\``)
    log(`     → see: rules/core/local-rule-override.md`)
  } else {
    log(`  ✓ all local rules have proper override declarations (or no clade-core refs)`)
  }
}

// SWEEP-002: 對 5 consumer 掃 .mcp.json 是否含 codebase-memory-mcp entry。
// /oops Mode A 走 mcp__codebase-memory-mcp__search_code 查 clade pitfalls；entry 缺則 agent 只能 fallback rg，
// 跨 consumer 知識庫查詢退化成全文 grep。純 warn — 不自動寫 .mcp.json（會干擾 consumer 自家 MCP 配置）。
// See: docs/pitfalls/2026-05-18-consumer-mcp-codebase-memory-missing.md
async function auditMcpCodebaseMemory(consumers) {
  log('')
  log('## MCP config audit (codebase-memory-mcp entry)')
  let missing = 0
  for (const c of consumers) {
    const parts = c.path.split('/').filter(Boolean)
    // starter monorepo: consumer.path = .../<repo>/template → 用 parent dir name as id
    const consumerId = parts.slice(-1)[0] === 'template' ? parts.slice(-2)[0] : parts.slice(-1)[0]
    // starter monorepo: consumer.path = .../template，user 跑 Claude 通常 cwd 在 repo root → 兩處都掃
    const candidates = [join(c.path, '.mcp.json'), join(c.path, '..', '.mcp.json')]
    const found = candidates.filter((p) => existsSync(p))
    if (found.length === 0) {
      log(`  ✗ ${consumerId}: 無 .mcp.json (檢查 ${c.path} 與 parent)`)
      missing++
      continue
    }
    let hasEntry = false
    for (const p of found) {
      try {
        const d = JSON.parse(await readFile(p, 'utf8'))
        if (Object.keys(d.mcpServers ?? {}).includes('codebase-memory-mcp')) {
          hasEntry = true
          break
        }
      } catch (e) {
        log(`  ⚠ ${consumerId}: .mcp.json parse error at ${p}: ${e.message}`)
      }
    }
    if (hasEntry) {
      log(`  ✓ ${consumerId}: codebase-memory-mcp entry present`)
    } else {
      log(
        `  ✗ ${consumerId}: .mcp.json 缺 codebase-memory-mcp entry (locations: ${found.join(', ')})`,
      )
      missing++
    }
  }
  if (missing > 0) {
    log(`  ⚠ ${missing}/${consumers.length} consumer 缺 codebase-memory-mcp entry`)
    log(`     → /oops Mode A 無法用 mcp search_code，agent 會 fallback rg 退化全文 grep`)
    log(`     → 補法：consumer .mcp.json 的 mcpServers 加`)
    log(
      `         "codebase-memory-mcp": { "type": "stdio", "command": "<absolute path to your codebase-memory-mcp binary>" }`,
    )
  }
}

// SWEEP-008: 比較 docs/digests/ 最新檔與 now，超過 14 天 → reminder 跑 improvement-digest。
// 純 warn — 不主動跑（避免 surprise user；digest 是事件觸發，不綁週期，但提醒不無謂）。
// See: rules/local/improvement-loop.md § 8
async function checkDigestCadence() {
  log('')
  log('## Digest cadence check')
  const digestDir = join(repoRoot, 'docs', 'digests')
  if (!existsSync(digestDir)) {
    log('  ⚠ docs/digests/ 目錄不存在')
    return
  }
  const files = (await readdir(digestDir))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .toSorted()
  if (files.length === 0) {
    log('  ⚠ docs/digests/ 內無 digest 檔')
    return
  }
  const latest = files[files.length - 1]
  const latestDate = new Date(latest.replace('.md', ''))
  const ageDays = Math.floor((Date.now() - latestDate.getTime()) / (1000 * 60 * 60 * 24))
  if (ageDays > 14) {
    log(`  ⚠ improvement-digest 久未跑 — 最新檔 ${latest}（${ageDays} 天前）`)
    log(`     → 手動觸發：node vendor/scripts/improvement-digest.mjs`)
  } else {
    log(`  ✓ latest digest ${latest}（${ageDays} 天前）`)
  }
}

/**
 * 掃每個 consumer（含 clade 自身 repo）的 stash list 處理 'clade-propagate-' 前綴 stash。
 * 預設行為（prune=true）：drop 所有時間戳早於本次 propagate 開始的過期 stash，
 *   避免 pop 失敗的殘留持續累積；本次 propagate 留下的（時間戳 ≥ thresholdTimestamp）保留
 *   讓 user 自行 pop / drop。
 * prune=false：純警示列出，不 drop（--keep-stale-stashes）。
 * dryRun=true：列出計畫但不執行。
 * Drop 後 unreachable commits 仍可由 git fsck --lost-found 在 ~30 天內救回。
 */
async function handleStaleStashes(consumers, { thresholdTimestamp, prune, dryRun }) {
  const targets = [...consumers.map((c) => c.path), repoRoot]
  const seenTops = new Set()
  const reports = []

  for (const path of targets) {
    let gitTop
    try {
      const r = await runGit(path, ['rev-parse', '--show-toplevel'])
      gitTop = r.stdout.trim()
    } catch {
      continue
    }
    if (seenTops.has(gitTop)) continue
    seenTops.add(gitTop)

    let list
    try {
      list = await runGit(gitTop, ['stash', 'list'])
    } catch {
      continue
    }

    const entries = []
    for (const line of list.stdout.split('\n')) {
      const m = line.match(/^stash@\{(\d+)\}: .*clade-propagate-v[\d.]+-(\d+)/)
      if (!m) continue
      entries.push({
        ref: `stash@{${m[1]}}`,
        index: parseInt(m[1], 10),
        timestamp: parseInt(m[2], 10),
        line,
      })
    }
    if (entries.length === 0) continue

    const stale = entries.filter((e) => e.timestamp < thresholdTimestamp)
    const fresh = entries.filter((e) => e.timestamp >= thresholdTimestamp)
    reports.push({ gitTop, entries, stale, fresh })
  }

  if (reports.length === 0) return
  log('')

  if (!prune) {
    log(`⚠ 殘留 clade-propagate-* stash（--keep-stale-stashes 啟用，純警示）：`)
    for (const r of reports) {
      log(`  ${r.gitTop}  (${r.entries.length} 條)`)
      for (const e of r.entries) log(`    ${e.line}`)
      log(`    清法：cd ${r.gitTop} && git stash drop stash@{N}（小心別誤刪真實 WIP stash）`)
    }
    return
  }

  const totalStale = reports.reduce((acc, r) => acc + r.stale.length, 0)
  const totalFresh = reports.reduce((acc, r) => acc + r.fresh.length, 0)
  if (totalStale === 0) {
    log(`✂ Stale stash 清理：無過期 clade-propagate-* stash（${totalFresh} 條本次/更新的保留）`)
    return
  }

  log(
    `✂ Prune 過期 clade-propagate-* stash（時間戳早於本次 propagate 起點視為殭屍）${dryRun ? ' [dry-run]' : ''}：`,
  )
  for (const r of reports) {
    if (r.stale.length === 0) {
      log(`  ${r.gitTop}  — 無過期 stash（${r.fresh.length} 條本次/更新的保留）`)
      continue
    }
    log(`  ${r.gitTop}  — drop ${r.stale.length} 條，保留 ${r.fresh.length} 條`)
    // 從大 index 往小 drop，避免 drop 後其餘 ref 位移
    const order = [...r.stale].toSorted((a, b) => b.index - a.index)
    for (const s of order) {
      log(`    drop ${s.line}`)
      if (dryRun) continue
      try {
        await runGit(r.gitTop, ['stash', 'drop', s.ref])
      } catch (err) {
        log(`      ⚠ drop 失敗: ${err.message.split('\n')[0]}`)
      }
    }
  }
  log('')
  log(`  ℹ Drop 後 ~30 天內可由 git fsck --lost-found 救回（unreachable commits）`)
  log(`  ℹ 不想自動 drop，下次跑 propagate 加 --keep-stale-stashes`)
}

/**
 * --audit-only 模式：對每個 consumer 列 plugin 鎖版 vs marketplace targetVersion 差距，
 * 不寫不 commit 不跑 sync。純資訊性。
 */
async function runAuditOnly(consumers, targetVersion) {
  log('--audit-only mode: 列 plugin drift（不執行任何寫入）')
  log('')
  for (const c of consumers) {
    const hubJson = join(c.path, '.claude', 'hub.json')
    if (!existsSync(hubJson)) {
      log(`▸ ${c.path}`)
      log(`  ⚠ 無 .claude/hub.json — 跳過`)
      continue
    }
    let manifest
    try {
      manifest = JSON.parse(await readFile(hubJson, 'utf8'))
    } catch (err) {
      log(`▸ ${c.path}`)
      log(`  ✘ hub.json 解析失敗：${err.message.split('\n')[0]}`)
      continue
    }
    const { drift } = await auditPluginDrift({
      consumerPath: c.path,
      manifest,
      targetVersion,
    })
    const orphans = await findOrphanPlugins({ consumerPath: c.path, manifest })
    log(`▸ ${c.path}  (hub.json v${manifest.version || '?'})`)
    for (const line of formatDriftReport(drift)) log(line)
    for (const line of formatOrphanReport(orphans)) log(line)
    log('')
  }
}

function printPluginSummary(summary) {
  if (summary.length === 0) return
  const totalUpdated = summary.reduce((n, s) => n + s.updated.length, 0)
  const totalInstalled = summary.reduce((n, s) => n + (s.installed?.length || 0), 0)
  const totalFailed = summary.reduce((n, s) => n + s.failed.length, 0)
  const totalSkipped = summary.reduce((n, s) => n + s.skipped.length, 0)
  log('')
  log(
    `Plugin sync: updated=${totalUpdated} installed=${totalInstalled} failed=${totalFailed} skipped=${totalSkipped}`,
  )
  for (const s of summary) {
    const parts = []
    if (s.updated.length) parts.push(`updated=${s.updated.join(',')}`)
    if (s.installed?.length) parts.push(`installed=${s.installed.join(',')}`)
    if (s.failed.length) parts.push(`failed=${s.failed.join(',')}`)
    if (s.skipped.length) parts.push(`skipped=${s.skipped.join(',')}`)
    if (parts.length === 0) continue
    log(`  ${s.consumer} — ${parts.join(' ')}`)
  }
  if (totalUpdated > 0 || totalInstalled > 0) {
    log('')
    log('  ℹ consumer 的 Claude Code session 需重啟才會載入新版 plugin（CLI 限制）')
  }
}

function printOrphanSummary(summary) {
  const withOrphans = summary.filter((s) => s.orphans.length > 0)
  if (withOrphans.length === 0) return
  log('')
  const totalUninstalled = withOrphans.reduce((n, s) => n + s.uninstalled.length, 0)
  const totalDetected = withOrphans.reduce((n, s) => n + s.orphans.length, 0)
  log(`Orphan plugins: detected=${totalDetected} uninstalled=${totalUninstalled}`)
  for (const s of withOrphans) {
    const list = s.orphans.map((o) => `${o.plugin}@${o.version}`).join(', ')
    if (s.uninstalled.length > 0) {
      log(`  ${s.consumer} — uninstalled: ${s.uninstalled.join(', ')}`)
    } else {
      log(`  ${s.consumer} — detected: ${list}`)
    }
    if (s.uninstallFailed.length > 0) {
      log(`    ⚠ uninstall failed: ${s.uninstallFailed.join(', ')}`)
    }
  }
  if (totalUninstalled === 0 && totalDetected > 0) {
    log('')
    log('  ℹ orphan = installed_plugins 內掛 @clade 但 manifest 沒列。預設只警告；')
    log('     確認可清後重跑 `node scripts/propagate.mjs --uninstall-orphans` 自動處理。')
  }
}

async function readCentralVersion() {
  const p = join(repoRoot, '.claude-plugin', 'marketplace.json')
  const m = JSON.parse(await readFile(p, 'utf8'))
  if (!m.metadata?.version) fail('marketplace.json metadata.version 缺')
  return m.metadata.version
}

const CLADE_GITATTRIBUTES_BEGIN =
  '# clade-managed merge drivers — managed by propagate.mjs (do not edit between markers)'
const CLADE_GITATTRIBUTES_END = '# end clade-managed merge drivers'
const CLADE_GITATTRIBUTES_BLOCK = [
  CLADE_GITATTRIBUTES_BEGIN,
  '.claude/hub.json merge=clade-regenerate',
  '.claude/.hub-state.json merge=clade-regenerate',
  CLADE_GITATTRIBUTES_END,
  '',
].join('\n')

/**
 * Register the clade-regenerate merge driver in the consumer's git config
 * and ensure the .gitattributes block is present. Idempotent.
 *
 * Driver semantics: see vendor/scripts/git-merge-clade-regenerate.mjs.
 */
async function ensureCladeRegenerateDriver(consumerPath) {
  const driverScript = join(consumerPath, 'scripts', 'git-merge-clade-regenerate.mjs')
  if (!existsSync(driverScript)) {
    // sync-vendor did not write it (unexpected) — skip silently.
    return
  }

  // Git config: idempotent set.
  const driverCmd = 'node scripts/git-merge-clade-regenerate.mjs %O %A %B %P'
  try {
    const existing = await execFile(
      'git',
      ['-C', consumerPath, 'config', '--get', 'merge.clade-regenerate.driver'],
      { maxBuffer: 1024 * 1024 },
    )
    if (existing.stdout.trim() !== driverCmd) {
      await execFile('git', [
        '-C',
        consumerPath,
        'config',
        'merge.clade-regenerate.driver',
        driverCmd,
      ])
      log(`  ↻ git config merge.clade-regenerate.driver registered`)
    }
  } catch {
    // not set yet
    await execFile('git', [
      '-C',
      consumerPath,
      'config',
      'merge.clade-regenerate.driver',
      driverCmd,
    ])
    await execFile('git', [
      '-C',
      consumerPath,
      'config',
      'merge.clade-regenerate.name',
      'clade-regenerate (validate ours JSON, conflict on parse failure)',
    ])
    log(`  ↻ git config merge.clade-regenerate.driver registered`)
  }

  // .gitattributes block: idempotent insert.
  const gaPath = join(consumerPath, '.gitattributes')
  let current = ''
  if (existsSync(gaPath)) {
    try {
      current = await readFile(gaPath, 'utf8')
    } catch {
      current = ''
    }
  }
  if (current.includes(CLADE_GITATTRIBUTES_BEGIN)) {
    // Already installed — refresh content within markers in case driver paths
    // changed in the future. For now: check end marker exists too; if not,
    // replace the partial block.
    if (!current.includes(CLADE_GITATTRIBUTES_END)) {
      // malformed — strip from begin to EOF, append fresh block
      const cleaned = current.split(CLADE_GITATTRIBUTES_BEGIN)[0]
      await writeFile(gaPath, `${cleaned.replace(/\n*$/, '\n')}${CLADE_GITATTRIBUTES_BLOCK}`)
      log(`  ↻ .gitattributes clade block repaired (malformed marker)`)
    }
    return
  }
  const next = `${current.replace(/\n*$/, '\n')}${current.length > 0 ? '\n' : ''}${CLADE_GITATTRIBUTES_BLOCK}`
  await writeFile(gaPath, next)
  log(`  ↻ .gitattributes clade block appended (merge=clade-regenerate)`)
}

async function readConsumersLocal() {
  const p = join(repoRoot, 'consumers.local')
  if (!existsSync(p)) return []
  const raw = await readFile(p, 'utf8')
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map(parseConsumerLine)
}

function parseConsumerLine(line) {
  const tokens = line.split(/\s+/)
  const config = { path: tokens[0], flow: 'main' }
  for (const t of tokens.slice(1)) {
    const [k, v] = t.split('=')
    if (k === 'flow' && (v === 'main' || v === 'pr' || v === 'auto-commit')) {
      config.flow = v
    }
  }
  return config
}

async function propagateOne(consumer, targetVersion, branchName, pluginSummary, orphanSummary) {
  const { path: consumerPath, flow } = consumer
  log(`▸ ${consumerPath} (flow=${flow})`)
  const hubJson = join(consumerPath, '.claude', 'hub.json')

  if (!existsSync(hubJson)) {
    log(`  ⚠ no .claude/hub.json — skip`)
    return 'skipped'
  }

  // Surface active session claims so user sees「別 session 還活著」前 propagate
  // touches working tree. Non-blocking — auto-stash still runs as usual; this
  // is awareness, not enforcement (enforcement comes from Phase 3 audit).
  try {
    const claims = readActiveClaims(consumerPath)
    if (claims.length > 0) {
      log(`  ⚠ ${claims.length} active session claim(s) on this consumer:`)
      log(formatClaimsSummary(claims).replace(/^ {2}-/gm, '       -'))
    }
  } catch {
    // best-effort; never block propagate
  }

  // Fixtures Reference Contract (rules/core/fixtures-reference.md):
  // warn (not block) when consumer lacks docs/FIXTURES.md. Per-consumer follow-up.
  const fixturesPath = join(consumerPath, 'docs', 'FIXTURES.md')
  const fixturesPathLower = join(consumerPath, 'docs', 'fixtures.md')
  if (!existsSync(fixturesPath) && !existsSync(fixturesPathLower)) {
    log(`  ⚠ missing docs/FIXTURES.md — required by rules/core/fixtures-reference.md`)
    log(`     per-consumer follow-up: create the file with a「Test Identities」section`)
    log(`     before next /spectra-propose containing [review:ui] items with sample references.`)
  }

  // Audit consumer workflow 引用 vendored action 是否漏 actions/checkout。
  // 機器級防呆 — README 警告對使用者已被驗證無效（v1.157~v1.159 連續修同類問題），
  // 故升級為 propagate hard-fail。consumer 必須先補 checkout 才能繼續同步 clade。
  const vendoredNames = listVendoredActionNames()
  if (vendoredNames.length > 0) {
    const findings = await auditConsumerWorkflows(consumerPath, vendoredNames)
    if (findings.length > 0) {
      log(`  ✘ vendored action checkout audit 失敗（${findings.length} finding）：`)
      for (const f of findings) {
        log(
          `     .github/workflows/${f.workflow}:${f.line}  job=${f.job}  uses=./.github/actions/${f.action}  ← 缺 prior actions/checkout`,
        )
      }
      log(
        `     修法：在該 job 的 steps 第一個加 \`- uses: actions/checkout@v5\`，commit 後重跑 propagate`,
      )
      return 'failed'
    }
  }

  let manifest
  try {
    manifest = JSON.parse(await readFile(hubJson, 'utf8'))
  } catch (err) {
    log(`  ✘ hub.json 解析失敗：${err.message.split('\n')[0]}`)
    log(
      `     若是 conflict marker（<<<<<<< / =======），先解再重跑：保留 clade 寫入端、丟 stashed 端；clade-managed state 檔不應出現 user 自寫衝突。`,
    )
    return 'failed'
  }
  // Always invoke the commit flow — sync (vendor + rules + codex) MUST run
  // every propagate even when hub.json is already at targetVersion. Each sub-flow
  // decides internally whether to write hub.json (conditional on willBump) and
  // whether to commit (conditional on staged diff after sync).
  const commitStatus = await runCommitFlow(
    consumerPath,
    flow,
    hubJson,
    manifest,
    targetVersion,
    branchName,
  )

  // 不論 hub.json 是否需 commit，plugin 仍可能落後（v0.3.21 之前 propagate 不碰 plugin），
  // 故每次 propagate 都跑 plugin sync 把 plugin 拉齊到 marketplace targetVersion。
  await runPluginSync(consumerPath, targetVersion, pluginSummary, orphanSummary)

  return commitStatus
}

async function runCommitFlow(consumerPath, flow, hubJson, manifest, targetVersion, branchName) {
  // willBump 必須晚到 resetCladePlumbing 之後才能算 — 否則 dirty consumer 上次 propagate
  // 寫的 working tree hub.json（uncommitted）會被誤判「已升級」，導致這次 propagate skip
  // write，後續 resetCladePlumbing 又把 hub.json 退回 HEAD 舊版本（淨退版）。
  // 改成 let，先預宣告、reset 之後重讀 manifest 再算。
  let willBump = manifest.version !== targetVersion

  // 找 git toplevel（支援 monorepo 子目錄 consumer）
  let gitTop
  try {
    const r = await runGit(consumerPath, ['rev-parse', '--show-toplevel'])
    gitTop = r.stdout.trim()
  } catch {
    if (DRY_RUN) {
      log(`  --dry-run; not under a git repo — would write hub.json + sync (no commit)`)
      return willBump ? 'bumped' : 'skipped'
    }
    log(`  ⚠ not under a git repo — write hub.json only, no commit/sync`)
    if (willBump) {
      manifest.version = targetVersion
      await writeFile(hubJson, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    }
    return willBump ? 'bumped' : 'skipped'
  }

  if (gitTop !== consumerPath) {
    log(`  ℹ git root: ${gitTop} (consumer 在子目錄)`)
  }

  if (flow === 'main') {
    return await propagateMainFlow(gitTop, consumerPath, targetVersion, manifest, hubJson)
  }
  if (flow === 'auto-commit') {
    return await propagateAutoCommitFlow(gitTop, consumerPath, targetVersion, manifest, hubJson)
  }
  return await propagatePrFlow(gitTop, consumerPath, targetVersion, manifest, hubJson, branchName)
}

/**
 * 把 consumer 的 hub-* plugin 升到 marketplace targetVersion。
 *
 * 設計：每次 propagate 都跑（不論 commit flow 是否真有 commit）— hub.json 對齊 ≠ plugin 對齊，
 * v0.3.21 之前 propagate 不碰 plugin，所以舊 consumer 即使 hub.json 是最新，
 * plugin cache 仍鎖在初始安裝版。
 *
 * --skip-plugins  跳過（debug / 暫時不想動 plugin 用）
 * 沒 claude CLI    跳過（不擋 propagate 主流程，環境問題不該擋同步）
 *
 * 失敗策略：單一 plugin update 失敗只 log，繼續下一個；summary 由 caller 印。
 */
async function runPluginSync(consumerPath, targetVersion, pluginSummary, orphanSummary) {
  if (SKIP_PLUGINS) {
    log(`  ↳ plugin sync skipped (--skip-plugins)`)
    return
  }
  if (!(await hasClaudeCli())) {
    log(`  ↳ plugin sync skipped (claude CLI 不在 PATH)`)
    return
  }

  // 重讀 manifest（commit flow 可能剛寫過 hub.json）
  const hubJsonPath = join(consumerPath, '.claude', 'hub.json')
  let manifest
  try {
    manifest = JSON.parse(await readFile(hubJsonPath, 'utf8'))
  } catch (err) {
    log(`  ↳ plugin sync skipped: hub.json 解析失敗 (${err.message.split('\n')[0]})`)
    return
  }

  // 升版（drift / missing）
  const { drift } = await auditPluginDrift({ consumerPath, manifest, targetVersion })
  const needsUpdate = drift.filter((d) => d.status !== 'aligned')

  if (needsUpdate.length === 0) {
    log(`  ↳ plugin sync: 全部對齊 v${targetVersion}`)
  } else {
    log(`  ↳ plugin sync: ${needsUpdate.length} 個 plugin 需升版`)
    for (const line of formatDriftReport(needsUpdate)) log(`  ${line}`)
    const result = await updatePluginsForConsumer({
      consumerPath,
      // 帶 status 進去讓 lib 對 missing 走 install、drift 走 update
      plugins: needsUpdate.map((d) => ({ name: d.plugin, status: d.status })),
      dryRun: DRY_RUN,
      log: (m) => log(m),
    })
    pluginSummary.push({ consumer: consumerPath, ...result })
  }

  // Orphan 偵測（installed 但 manifest 沒列）
  const orphans = await findOrphanPlugins({ consumerPath, manifest })
  if (orphans.length === 0) return

  log(`  ↳ orphan: ${orphans.length} 個 plugin 已裝但 manifest 未列`)
  for (const line of formatOrphanReport(orphans)) log(`  ${line}`)

  if (!UNINSTALL_ORPHANS) {
    orphanSummary.push({ consumer: consumerPath, orphans, uninstalled: [], uninstallFailed: [] })
    log(`     （加 --uninstall-orphans 才會主動清；目前只警告）`)
    return
  }

  const r = await uninstallOrphansForConsumer({
    consumerPath,
    orphans,
    dryRun: DRY_RUN,
    log: (m) => log(m),
  })
  orphanSummary.push({
    consumer: consumerPath,
    orphans,
    uninstalled: r.uninstalled,
    uninstallFailed: r.failed,
  })
}

async function propagateMainFlow(gitTop, consumerPath, targetVersion, manifest, hubJson) {
  let willBump = manifest.version !== targetVersion

  // 偵測 dirty — 決定走 commit/push 路線（clean）還是 local-only 路線（dirty）
  let wtStatus = await runGit(gitTop, ['status', '--porcelain'])
  let isDirty = wtStatus.stdout.trim().length > 0

  // current branch（clean 路線 push 對象 / 訊息用）
  const cb = await runGit(gitTop, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const currentBranch = cb.stdout.trim()

  // Auto-reset clade plumbing：hub.json / .hub-state.json 是 clade 寫的權威檔案，
  // 任何 dirty/UU 狀態都是先前 propagate 失敗殘留，stash 之前先 reset 才能避免
  // 把破檔包進 stash → pop 衝突 → 寫進 conflict marker → JSON.parse 失敗的 cycle。
  // v0.3.49 同樣 reset LOCKED 投影檔（rules/skills/hooks/agents/commands）— consumer 不該
  // 改投影檔，user staged 改動會被 reset 並 emit warning（提示 reflog 30 天可救）。
  // TD-005 fix：vendor 散播檔（scripts/review-gui.mts 等）也同樣 reset；之前漏了這層，
  // user 對 vendor 檔的 dirty 改動被 auto-stash 包進去，sync-vendor --force 寫新版後
  // pop 必衝突 → UU 狀態。
  if (isDirty) {
    const resetPlumbing = await resetCladePlumbing(gitTop)
    if (resetPlumbing.length > 0) {
      log(`  ↻ 重置 clade plumbing 到 HEAD（避免 stash pop 衝突）：${resetPlumbing.join(', ')}`)
    }
    const projection = await resetCladeManagedProjections(gitTop)
    if (projection.warned.length > 0) {
      log(`  ⚠ ${projection.warned.length} 個 LOCKED 投影檔有 user 改動，將被 reset 到 HEAD：`)
      for (const { code, path } of projection.warned) log(`       ${code} ${path}`)
      log(
        `     governance：consumer 端不該改投影檔（先回 clade 改、再 propagate）；reflog 30 天內可救`,
      )
    }
    if (projection.reset.length > 0) {
      log(`  ↻ 重置 ${projection.reset.length} 個 LOCKED 投影檔到 HEAD`)
    }
    const vendor = await resetCladeManagedVendorTargets(gitTop, consumerPath, manifest)
    if (vendor.warned.length > 0) {
      log(`  ⚠ ${vendor.warned.length} 個 vendor 散播檔有 user 改動，將被 reset 到 HEAD：`)
      for (const { code, path } of vendor.warned) log(`       ${code} ${path}`)
      log(
        `     governance：consumer 端不該改 vendor 散播檔（先回 clade source 改、再 propagate）；reflog 30 天內可救`,
      )
      if (vendor.rescuePath) {
        log(`     rescue patch: ${vendor.rescuePath}（30 天內可 git apply 救回）`)
      }
    }
    if (vendor.reset.length > 0) {
      log(`  ↻ 重置 ${vendor.reset.length} 個 vendor 散播檔到 HEAD`)
    }
    if (resetPlumbing.length > 0 || projection.reset.length > 0 || vendor.reset.length > 0) {
      // 重新計算 dirty 狀態（plumbing + 投影檔 + vendor 是唯一 dirty 來源時 isDirty 變 false）
      wtStatus = await runGit(gitTop, ['status', '--porcelain'])
      isDirty = wtStatus.stdout.trim().length > 0
    }
    // resetCladePlumbing 把 hub.json reset 到 HEAD — 重讀 manifest + 重算 willBump，
    // 避免「上次 propagate 寫了 working tree v1.3.85 但沒 commit → 這次讀 working tree
    // 誤判 willBump=false → 不寫 → reset 又退回 HEAD 舊版」的淨退版 bug。
    if (resetPlumbing.length > 0) {
      try {
        manifest = JSON.parse(await readFile(hubJson, 'utf8'))
        willBump = manifest.version !== targetVersion
      } catch {
        // 讀失敗讓既有 hub.json 處理邏輯 surface error
      }
    }
  }

  // willBump 決定後 log（晚到 reset 之後算才反映 HEAD 真實版本）
  if (willBump) {
    log(`  bumping ${manifest.version} → ${targetVersion}`)
  } else {
    log(`  hub.json already at v${targetVersion} — checking sync drift`)
  }

  // pre-check: dirty 時若 unmerged path（UU/AA/DU/UD/AU/UA/DD）仍存在於 .claude/ 下
  // （非 plumbing — plumbing 已在上面 reset 掉），直接 skip 並提示。理由：auto-stash
  // 會把含 conflict marker 的檔案塞進 stash，寫完投影 pop 回來必再生新衝突 →
  // 多輪 propagate 進入 whack-a-mole 迴圈。
  if (isDirty) {
    const unmergedHubFiles = wtStatus.stdout
      .split('\n')
      .filter((line) => /^(UU|AA|DU|UD|AU|UA|DD) /.test(line))
      .map((line) => line.slice(3))
      // .agents/ .codex/ 加入偵測 — sync-to-agents 寫的 derived 投影；之前漏掉
      // 導致 wt-helper merge-back 失敗路徑留下的 UU 沒被 propagate 偵測，
      // 進入 auto-stash whack-a-mole loop。
      .filter(
        (p) =>
          p.startsWith('.claude/') ||
          p.includes('/.claude/') ||
          p.startsWith('.codex/') ||
          p.startsWith('.agents/'),
      )
    if (unmergedHubFiles.length > 0) {
      log(`  ✘ dirty consumer 含 unmerged clade-managed 檔案 — skip：`)
      for (const p of unmergedHubFiles) log(`     ${p}`)
      log(`     auto-stash 會把 conflict marker 包進 stash 再 pop 出來重生新衝突，先解再重跑。`)
      log(`     建議解法（保留 clade 寫入端）：`)
      log(`       cd ${gitTop}`)
      log(
        `       sed -i '' '/^<<<<<<< Updated upstream$/d; /^=======$/,/^>>>>>>> Stashed changes$/d' <檔>`,
      )
      log(`       git add <檔>`)
      return 'skipped'
    }
  }

  // dirty handling — auto-stash by default
  // - --no-stash: dirty 直接 skip（既有 escape hatch，不變）
  // - --mix-dirty: 主動跳過 stash，直接寫投影到 dirty WT（不 stage、不 commit、不 push）
  // - dirty + stash 成功: 走 local-only（寫投影 + stage、不 commit/push）→ unstash 後乾淨分離
  // - dirty + stash 失敗: fallback 寫進 dirty WT，不 stage、不 commit → user 自行區分
  let stashTag = null
  let stashFailedFallback = false
  if (isDirty) {
    if (NO_STASH) {
      log(`  ⚠ working tree dirty — skip (--no-stash)`)
      return 'skipped'
    }
    if (MIX_DIRTY) {
      log(
        `  → --mix-dirty：寫投影到 dirty working tree（不 stash、不 stage、不 commit、不 push；user WIP + 投影更新混在 unstaged 由 user 自行 /commit）`,
      )
      stashFailedFallback = true
    } else {
      try {
        stashTag = await maybeStash(gitTop, targetVersion)
      } catch (err) {
        if (err.message !== 'dirty-skip') throw err
        log(
          `  → 改走 local-only fallback：寫投影到 dirty working tree（不 stage、不 commit；git status 自行檢視）`,
        )
        stashFailedFallback = true
      }
    }
  }

  if (DRY_RUN) {
    const writePart = willBump ? 'write hub.json + sync' : 'sync (hub.json unchanged)'
    const action = isDirty
      ? `${writePart} (dirty: ${stashFailedFallback ? 'fallback no-stage' : 'stage only'}, no commit/push)`
      : `${writePart} + commit (if drift) + push origin ${currentBranch}`
    log(`  --dry-run; would ${action}`)
    if (stashTag) await maybeUnstash(gitTop, stashTag)
    return isDirty ? 'bumped-local' : willBump ? 'bumped' : 'skipped'
  }

  let result
  try {
    // write hub.json — 只在版本實際升級時寫；對齊版本則 noop（避免無謂 mtime 改動 +
    // 確保 git diff 真實反映 sync 帶來的 vendor/rules 變動）
    if (willBump) {
      manifest.version = targetVersion
      await writeFile(hubJson, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

      // post-write validation：寫完立即重讀 + JSON.parse，catch corruption（罕見 — fs error
      // 或同時被別的 process 寫；但代價很小，避免下一次 propagate 才發現 plugin sync 卡住）
      try {
        const written = await readFile(hubJson, 'utf8')
        JSON.parse(written)
      } catch (err) {
        log(`  ✘ hub.json 寫入後 JSON.parse 失敗 — 中止此 consumer (${err.message.split('\n')[0]})`)
        log(
          `     已寫的檔案保留在: ${hubJson}（手動修或 git checkout HEAD -- ${hubJson} 後重跑 propagate）`,
        )
        result = 'failed'
        if (stashTag) await maybeUnstash(gitTop, stashTag)
        return result
      }
    }

    // sync rules + codex projection（讓 .claude/ 與 .agents/ 在同一個 commit 內保持同步）
    const syncOk = await runConsumerSync(consumerPath)
    if (!syncOk) {
      log(`  ✘ sync 失敗 — 中止此 consumer，hub.json 已修改但未 commit`)
      result = 'failed'
    } else if (isDirty) {
      // local-only 路線：不 commit、不 push
      if (stashFailedFallback) {
        log(
          `  ✓ 投影層已落地 (dirty + stash 失敗 fallback；未 stage、未 commit；user WIP 與投影更新混雜需自行區分)`,
        )
      } else {
        try {
          await runGit(gitTop, ['add', '-A'])
          log(
            `  ✓ 投影層已落地並 staged (dirty；未 commit/push；unstash 後 user WIP 在 unstaged，可分離 commit)`,
          )
        } catch (err) {
          log(`  ⚠ git add 失敗 (${err.message.split('\n')[0]}) — 投影檔已寫入但未 staged`)
        }
      }
      result = 'bumped-local'
    } else {
      // clean 路線：commit + push（既有邏輯）
      try {
        await runGit(gitTop, ['add', '-A'])
      } catch (err) {
        log(`  ✘ git add failed: ${err.message.split('\n')[0]}`)
        result = 'failed'
      }

      if (!result) {
        const diffStat = await runGit(gitTop, ['diff', '--cached', '--shortstat'])
        if (diffStat.stdout.trim().length === 0) {
          log(`  ✓ no drift — skip commit`)
          result = 'skipped'
        } else {
          const commitMsg = willBump
            ? `🧹 chore: 升級 clade 至 v${targetVersion}`
            : `🧹 chore: 同步 clade vendor/rules 至 v${targetVersion}`
          try {
            await runGit(gitTop, ['commit', '-m', commitMsg])
          } catch (err) {
            log(`  ✘ commit failed: ${err.message.split('\n')[0]}`)
            result = 'failed'
          }
        }
      }

      if (!result) {
        if (NO_PUSH) {
          log(`  ✓ committed (--no-push; 不 push 到 origin/${currentBranch})`)
          result = 'bumped'
        } else {
          try {
            await runGit(gitTop, ['push', 'origin', currentBranch])
            log(`  ✓ committed + pushed to ${currentBranch}`)
            result = 'bumped'
          } catch (err) {
            log(`  ⚠ commit ok but push failed: ${err.message.split('\n')[0]}`)
            log(`     local commit on ${currentBranch} stays; please push manually`)
            result = 'bumped'
          }
        }
      }
    }
  } finally {
    if (stashTag) await maybeUnstash(gitTop, stashTag)
  }
  return result
}

/**
 * v0.3.51 起 flow=auto-commit：給 starter template / read-only consumer 用。
 * v0.5.24 重寫：保留 user WIP，只 stage + commit clade-managed 路徑。
 *
 * 設計前提：consumer 標 flow=auto-commit 即承諾「clade 對 vendor + projection 有完整覆寫權」，
 * 但 user 仍可能在 starter 自家檔（assemble.ts、_dev-login.get.ts 等）有 WIP — 不該被打斷。
 *
 * 流程：
 *   1) collectCladeManagedRelPaths：vendor targets + LOCKED 投影 + plumbing
 *   2) 區分 dirty：clade-managed dirty vs user WIP（不 abort，分別處理）
 *   3) clade-managed dirty → dump rescue patch → reset to HEAD
 *   4) user WIP → log 並保留 unstaged，不動
 *   5) 寫 hub.json + post-write JSON.parse + runConsumerSync（vendor --force 已是現況）
 *   6) git add 只加 clade-managed paths → diff --cached check → commit → push
 *
 * 安全閥：reset 後若仍有 unmerged path（UU/AA 等）→ abort，避免進一步破壞。
 *
 * 適用：consumers.local 上 `flow=auto-commit` 的 consumer。對 active dev consumer 仍不建議
 * （reset 雖然只動 clade-managed，但 active dev session 偶爾會在投影檔上實驗）。
 */
async function propagateAutoCommitFlow(gitTop, consumerPath, targetVersion, manifest, hubJson) {
  const willBump = manifest.version !== targetVersion

  // 1. 收集 clade-managed paths（相對 gitTop）
  const managedBefore = await collectCladeManagedRelPaths(gitTop, consumerPath, manifest)
  const managedSet = new Set(managedBefore)

  // 2. 區分 dirty 來源；user WIP 路徑記下，sync 後過濾用
  const status0 = await runGit(gitTop, ['status', '--porcelain'])
  const cladeDirty = []
  const userDirty = []
  const userWipPaths = new Set()
  for (const line of status0.stdout.split('\n')) {
    if (line.length < 4) continue
    const path = line.slice(3).split(' -> ').pop()
    const entry = { code: line.slice(0, 2), path }
    if (managedSet.has(path)) cladeDirty.push(entry)
    else {
      userDirty.push(entry)
      userWipPaths.add(path)
    }
  }

  // 3. log dirty 摘要（dry-run 與實際路徑共用）
  if (cladeDirty.length > 0) {
    log(`  ⚠ ${cladeDirty.length} 個 clade-managed 路徑 dirty，將 reset 到 HEAD：`)
    for (const { code, path } of cladeDirty.slice(0, 10)) log(`       ${code} ${path}`)
    if (cladeDirty.length > 10) log(`       ... 以及其他 ${cladeDirty.length - 10} 個`)
  }
  if (userDirty.length > 0) {
    log(`  ℹ ${userDirty.length} 個非 clade-managed 路徑 dirty（user WIP，保留 unstaged）：`)
    for (const { code, path } of userDirty.slice(0, 10)) log(`       ${code} ${path}`)
    if (userDirty.length > 10) log(`       ... 以及其他 ${userDirty.length - 10} 個`)
  }

  const cb = await runGit(gitTop, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const currentBranch = cb.stdout.trim()

  // dry-run 早退：不 dump rescue、不 reset、不寫任何東西
  if (DRY_RUN) {
    const writePart = willBump ? 'write hub.json + sync' : 'sync (hub.json unchanged)'
    const rescuePart = cladeDirty.length > 0 ? 'dump rescue patch + ' : ''
    log(
      `  --dry-run; would ${rescuePart}reset clade-managed + ${writePart} + stage clade-managed only + commit + push origin ${currentBranch}`,
    )
    return willBump ? 'bumped' : 'skipped'
  }

  // 4. clade-managed dirty → rescue dump + reset（這之後開始實際寫入）
  if (cladeDirty.length > 0) {
    const patchPath = await dumpRescuePatch(
      gitTop,
      consumerPath,
      cladeDirty.map((d) => d.path),
      'auto-commit',
    )
    if (patchPath)
      log(`     rescue patch: ${patchPath}（30 天內可 git apply 救回；reflog 同樣保留）`)
  }
  const reset = await resetPathsToHead(gitTop, managedBefore)
  if (reset > 0) log(`  ↻ 重置 ${reset} 個 clade-managed 路徑到 HEAD`)

  // 安全閥：reset 後仍有 unmerged path 直接 abort（避免 commit 殘破狀態）
  const status1 = await runGit(gitTop, ['status', '--porcelain'])
  const stillUnmerged = status1.stdout.split('\n').filter((l) => /^(UU|AA|DU|UD|AU|UA|DD) /.test(l))
  if (stillUnmerged.length > 0) {
    log(`  ✘ reset 後仍有 unmerged path — abort 避免 commit 殘破狀態：`)
    for (const l of stillUnmerged.slice(0, 10)) log(`     ${l}`)
    return 'failed'
  }

  // 5. 寫 hub.json + sync
  if (willBump) {
    manifest.version = targetVersion
    await writeFile(hubJson, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    try {
      JSON.parse(await readFile(hubJson, 'utf8'))
    } catch (err) {
      log(`  ✘ hub.json 寫入後 JSON.parse 失敗 — 中止 (${err.message.split('\n')[0]})`)
      return 'failed'
    }
  }

  const syncOk = await runConsumerSync(consumerPath)
  if (!syncOk) {
    log(`  ✘ sync 失敗 — 中止 auto-commit flow`)
    return 'failed'
  }

  // 6. Stage = 「sync 後 dirty」減去 user WIP 路徑與 rescue patch 路徑。
  // 這樣不論 sync 寫到哪個路徑（含 .codex/、AGENTS.md、sync-to-agents.config.json
  // 等沒 LOCKED banner 的檔），都會被 stage；user WIP + rescue patch 明確排除。
  const status2 = await runGit(gitTop, ['status', '--porcelain'])
  const toStage = []
  for (const line of status2.stdout.split('\n')) {
    if (line.length < 4) continue
    const path = line.slice(3).split(' -> ').pop()
    if (userWipPaths.has(path)) continue
    if (path.includes('.clade/rescue/')) continue
    toStage.push(path)
  }
  if (toStage.length === 0) {
    log(`  ℹ 沒有 clade-managed 變動可 stage`)
    return 'skipped'
  }
  try {
    await gitAddPaths(gitTop, toStage)
  } catch (err) {
    log(`  ⚠ git add 失敗 (${err.message.split('\n')[0]})`)
    return 'failed'
  }

  const diffStat = await runGit(gitTop, ['diff', '--cached', '--shortstat'])
  if (diffStat.stdout.trim().length === 0) {
    log(`  ✓ clade-managed 路徑無變動 — skip commit`)
    return 'skipped'
  }

  const commitMsg = willBump
    ? `🧹 chore: 升級 clade 至 v${targetVersion}`
    : `🧹 chore: 同步 clade vendor/rules 至 v${targetVersion}`
  // auto-commit flow 設計上是「無人值守的 clade 投影 sync」，consumer 端 pre-commit
  // hook（vp lint/fmt、starter hygiene 等）對 vendored bundle / auto-generated 檔
  // 常見 false positive 會擋下 commit。投影層內容已在 clade 端跑過 `vp check`，
  // consumer hook 不是必要 gate。main / pr flow 仍走 hook，user 在 active dev
  // consumer 端的 commit 行為不變。詳見 docs/tech-debt.md TD-009。
  try {
    await runGit(gitTop, ['commit', '--no-verify', '-m', commitMsg])
  } catch (err) {
    log(`  ✘ commit failed: ${err.message.split('\n')[0]}`)
    return 'failed'
  }

  if (NO_PUSH) {
    log(`  ✓ auto-committed (--no-push; 不 push origin/${currentBranch})`)
    return 'bumped'
  }
  try {
    await runGit(gitTop, ['push', 'origin', currentBranch])
    log(`  ✓ auto-committed + pushed to ${currentBranch}`)
    return 'bumped'
  } catch (err) {
    log(`  ⚠ commit ok but push failed: ${err.message.split('\n')[0]}`)
    log(`     local commit on ${currentBranch} stays; please push manually`)
    return 'bumped'
  }
}

/**
 * 收集 clade-managed 路徑（相對 gitTop）— 給 auto-commit flow 拿來：
 *   - reset：只 reset 這些路徑，不碰 user WIP
 *   - rescue dump：只 dump 這些路徑的 diff
 *   - git add：只 stage 這些路徑
 *
 * 來源三層：
 *   1) sync-vendor 的 listVendorTargets dest（轉相對 gitTop；不在 gitTop 之下的略過）
 *   2) plumbing：.claude/hub.json、.claude/.hub-state.json
 *   3) LOCKED 投影檔：.claude/{rules,skills,hooks,agents,commands}/ 下含 banner 的檔
 *
 * 回傳 unique 排序後的相對路徑陣列。
 */
async function collectCladeManagedRelPaths(gitTop, consumerPath, manifest) {
  const paths = new Set()

  // 1. vendor targets
  const targets = await listVendorTargets({
    consumerRoot: consumerPath,
    cladeRoot: repoRoot,
    manifest,
  })
  for (const t of targets) {
    const rel = relative(gitTop, t.dest)
    if (!rel || rel.startsWith('..')) continue
    paths.add(rel)
  }

  // 2. plumbing
  for (const p of ['.claude/hub.json', '.claude/.hub-state.json']) {
    const abs = join(consumerPath, p)
    const rel = relative(gitTop, abs)
    if (!rel || rel.startsWith('..')) continue
    paths.add(rel)
  }

  // 3. LOCKED 投影檔（複用 collectLockedFiles 邏輯）
  // 注意：consumerPath 可能跟 gitTop 不同（monorepo 子目錄 consumer），SCAN_DIRS
  // 必須以 consumerPath 為基準掃，否則整個跑空（LOCKED 投影在 consumer 子目錄下，
  // gitTop 根本沒這層 .claude/）。collectLockedFiles 收集後仍用 gitTop 算相對路徑，
  // 給 git add 用。
  const LOCKED_BANNER = '🔒 LOCKED — managed by clade'
  const SCAN_DIRS = [
    '.claude/rules',
    '.claude/skills',
    '.claude/hooks',
    '.claude/agents',
    '.claude/commands',
  ]
  const SCAN_EXT_RE = /\.(md|sh|mjs|cjs|js|ts|tsx|json|yaml|yml)$/
  const collected = []
  for (const dir of SCAN_DIRS) {
    const fullDir = join(consumerPath, dir)
    if (!existsSync(fullDir)) continue
    await collectLockedFiles(fullDir, gitTop, LOCKED_BANNER, SCAN_EXT_RE, collected)
  }
  for (const rel of collected) paths.add(rel)

  // 4. sync-to-agents 投影目標（沒 LOCKED banner，但全由 sync-to-agents 自動生成）
  // .codex/, .agents/ 整個目錄 + AGENTS.md + .claude/sync-to-agents.config.json
  // 整個 dir 收集所有檔（含 untracked），確保 reset 與 stage 範圍涵蓋所有 sync 寫過的檔。
  const STA_FILES = ['.claude/sync-to-agents.config.json', 'AGENTS.md']
  const STA_DIRS = ['.codex', '.agents']
  for (const p of STA_FILES) {
    const abs = join(consumerPath, p)
    if (!existsSync(abs)) continue
    const rel = relative(gitTop, abs)
    if (!rel || rel.startsWith('..')) continue
    paths.add(rel)
  }
  for (const dir of STA_DIRS) {
    const fullDir = join(consumerPath, dir)
    if (!existsSync(fullDir)) continue
    const all = []
    await collectAllFiles(fullDir, gitTop, all)
    for (const rel of all) paths.add(rel)
  }

  return [...paths].toSorted()
}

async function collectAllFiles(dir, gitTop, into) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      await collectAllFiles(full, gitTop, into)
    } else if (e.isFile()) {
      const rel = full.startsWith(gitTop + '/') ? full.slice(gitTop.length + 1) : full
      into.push(rel)
    }
  }
}

/**
 * 把指定路徑的 git diff HEAD 內容 dump 到 .clade/rescue/<label>-<timestamp>.patch。
 * 給 auto-commit flow reset 之前的逃生口。
 *
 * 回傳寫入的檔案絕對路徑；若 diff 為空不寫，回傳 null。
 */
async function dumpRescuePatch(gitTop, consumerPath, paths, label) {
  if (paths.length === 0) return null
  let diff
  try {
    diff = await runGit(gitTop, ['diff', 'HEAD', '--', ...paths])
  } catch (err) {
    log(`  ⚠ rescue dump 失敗 (${err.message.split('\n')[0]}) — 繼續但無逃生口`)
    return null
  }
  if (!diff.stdout || diff.stdout.length === 0) return null
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = join(consumerPath, '.clade', 'rescue')
  const file = join(dir, `${label}-${ts}.patch`)
  try {
    await mkdir(dir, { recursive: true })
    // ensure .gitignore — rescue 是逃生口，永遠不該被 commit；雙保險（toStage 也會排除）
    const gitignore = join(dir, '.gitignore')
    if (!existsSync(gitignore)) {
      await writeFile(gitignore, '*\n!.gitignore\n', 'utf8')
    }
    await writeFile(file, diff.stdout, 'utf8')
    return file
  } catch (err) {
    log(`  ⚠ rescue patch 寫入失敗 (${err.message.split('\n')[0]}) — 繼續但無逃生口`)
    return null
  }
}

/**
 * 對單一 clade-managed 路徑強制回到「clade 權威狀態 = 等同 git checkout HEAD 後的乾淨樣態」：
 *   - 路徑在 HEAD：跑 `git checkout HEAD -- <file>` 還原（既有行為）
 *   - 路徑不在 HEAD（vendor / 投影檔首次散播但 consumer 還沒 commit）：
 *     `git rm --cached --ignore-unmatch` 撤 staged + `rm -f` 砍 working tree。
 *     之後 sync-vendor / sync-rules / sync-to-agents 會重寫乾淨副本進 working tree。
 *
 * TD-005 recurrence 2026-05-14 root cause：原本「不在 HEAD → ignore」會讓 dirty 檔案
 * 留下，後續 auto-stash `-u` 包進 stash → sync-vendor 寫新版 → stash pop 撞 AA conflict。
 * Fix：不在 HEAD 時改成「刪掉」而非 ignore，讓 auto-stash 沒東西可包。
 *
 * 回傳 'reset' | 'removed' | 'noop'。失敗仍 swallow（行為保守），由上層判斷後續流程。
 */
async function resetOrRemovePath(gitTop, relPath) {
  try {
    await runGit(gitTop, ['checkout', 'HEAD', '--', relPath])
    return 'reset'
  } catch {
    // 不在 HEAD — 視為「clade 之前散播但 consumer 還沒 commit」
  }
  let removed = false
  try {
    await runGit(gitTop, ['rm', '-f', '--cached', '--ignore-unmatch', '--', relPath])
    removed = true
  } catch {
    // 無 index entry — 純 untracked，rm 階段處理
  }
  try {
    await rm(join(gitTop, relPath), { force: true })
    removed = true
  } catch {
    // 不存在 / chmod 444 等 — 既有狀態已對齊 clean，當作 noop
  }
  return removed ? 'removed' : 'noop'
}

/**
 * 對指定路徑單檔 reset 到 HEAD；不在 HEAD 則砍掉（讓後續 sync 重寫）。
 * 不用 git reset --hard，避免誤動到清單外的 user WIP。
 * 回傳成功處理（reset 或 removed）的檔數。
 */
async function resetPathsToHead(gitTop, paths) {
  let count = 0
  for (const p of paths) {
    const outcome = await resetOrRemovePath(gitTop, p)
    if (outcome !== 'noop') count++
  }
  return count
}

/**
 * 分批 git add 路徑（避免單次 argv 超長）。
 */
async function gitAddPaths(gitTop, paths) {
  const BATCH = 200
  for (let i = 0; i < paths.length; i += BATCH) {
    const slice = paths.slice(i, i + BATCH)
    await runGit(gitTop, ['add', '--', ...slice])
  }
}

async function propagatePrFlow(gitTop, consumerPath, targetVersion, manifest, hubJson, branchName) {
  const willBump = manifest.version !== targetVersion

  // dirty handling — auto-stash by default；checkout/reset 不能容忍 dirty，必先 stash
  let stashTag
  try {
    stashTag = await maybeStash(gitTop, targetVersion)
  } catch (err) {
    if (err.message === 'dirty-skip') return 'skipped'
    throw err
  }

  // 記下進來時的 branch 當 base，散播完切回去
  const cb = await runGit(gitTop, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const baseBranch = cb.stdout.trim()
  if (baseBranch === branchName) {
    log(`  ⚠ 目前已在 '${branchName}' 上 — 請先切回 main/base branch 再跑`)
    await maybeUnstash(gitTop, stashTag)
    return 'skipped'
  }

  // branch 是否已存在
  let branchExists = true
  try {
    await runGit(gitTop, ['rev-parse', '--verify', branchName])
  } catch {
    branchExists = false
  }

  if (DRY_RUN) {
    const baseAction = branchExists
      ? `reset '${branchName}' to ${baseBranch}`
      : `create branch '${branchName}' from ${baseBranch}`
    const writePart = willBump ? '+ write hub.json + sync' : '+ sync (hub.json unchanged)'
    log(
      `  --dry-run; would ${baseAction} ${writePart} + commit (if drift), then switch back to ${baseBranch}`,
    )
    await maybeUnstash(gitTop, stashTag)
    return willBump ? 'bumped' : 'skipped'
  }

  let result
  try {
    // checkout / reset
    try {
      if (branchExists) {
        await runGit(gitTop, ['checkout', branchName])
        await runGit(gitTop, ['reset', '--hard', baseBranch])
        log(`  ↺ reset existing '${branchName}' to ${baseBranch}`)
      } else {
        await runGit(gitTop, ['checkout', '-b', branchName, baseBranch])
        log(`  + created '${branchName}' from ${baseBranch}`)
      }
    } catch (err) {
      log(`  ✘ checkout/reset failed: ${err.message.split('\n')[0]}`)
      // 嘗試切回 base 避免卡在中間狀態（unstash 在 finally 處理）
      await runGit(gitTop, ['checkout', baseBranch]).catch(() => {})
      return 'failed'
    }

    // 寫 hub.json — 只在 willBump 時寫
    if (willBump) {
      manifest.version = targetVersion
      await writeFile(hubJson, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    }

    // sync rules + codex projection
    const syncOk = await runConsumerSync(consumerPath)

    // commitState: 'committed' | 'no-drift' | 'failed'
    let commitState = 'failed'
    if (syncOk) {
      try {
        await runGit(gitTop, ['add', '-A'])
        const diffStat = await runGit(gitTop, ['diff', '--cached', '--shortstat'])
        if (diffStat.stdout.trim().length === 0) {
          log(`  ✓ no drift on '${branchName}' — skip commit`)
          commitState = 'no-drift'
        } else {
          const commitMsg = willBump
            ? `🧹 chore: 升級 clade 至 v${targetVersion}`
            : `🧹 chore: 同步 clade vendor/rules 至 v${targetVersion}`
          await runGit(gitTop, ['commit', '-m', commitMsg])
          commitState = 'committed'
        }
      } catch (err) {
        log(`  ✘ commit failed: ${err.message.split('\n')[0]}`)
      }
    } else {
      log(`  ✘ sync 失敗 — 跳過 commit`)
    }

    // 不論成敗，切回 base（unstash 必須在 base 上才能正確還原 user WIP）
    try {
      await runGit(gitTop, ['checkout', baseBranch])
    } catch (err) {
      log(`  ⚠ 切回 ${baseBranch} 失敗: ${err.message.split('\n')[0]}`)
    }

    if (commitState === 'failed') {
      result = 'failed'
    } else if (commitState === 'no-drift') {
      result = 'skipped'
    } else {
      const pushHint = branchExists ? 'git push --force-with-lease' : 'git push -u origin'
      log(`  ✓ '${branchName}' ready (back on ${baseBranch}) — please: ${pushHint} ${branchName}`)
      result = 'bumped'
    }
  } finally {
    await maybeUnstash(gitTop, stashTag)
  }
  return result
}

/**
 * 把 consumer 的 package.json clade-managed npm scripts 對齊到中央治理表。
 * 沒 package.json → 略過；package.json 解析失敗 → 不動，回 false（讓 sync 仍跑）。
 * 已對齊則 no-op。
 */
async function patchHubScripts(consumerPath) {
  const pkgPath = join(consumerPath, 'package.json')
  if (!existsSync(pkgPath)) return false

  let pkg
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  } catch (err) {
    log(`    ⚠ package.json 解析失敗，hub:* scripts 升級略過: ${err.message.split('\n')[0]}`)
    return false
  }
  pkg.scripts = pkg.scripts || {}

  const changed = []
  for (const [k, v] of Object.entries(HUB_SCRIPTS)) {
    if (PRESERVE_EXISTING_SCRIPTS.has(k) && pkg.scripts[k]) {
      continue
    }
    if (pkg.scripts[k] !== v) {
      pkg.scripts[k] = v
      changed.push(k)
    }
  }

  if (changed.length === 0) return false
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  log(`    ↻ clade-managed scripts 升級: ${changed.join(', ')}`)
  return true
}

/**
 * 在 consumer 端跑 sync-rules + sync-to-agents，把最新 rules/skills 拉進 .claude/
 * 並重投影 .agents/ .codex/ AGENTS.md。
 * 成功 → true；任一步驟硬失敗 → false（讓 caller 中止 commit）。
 * sync-to-agents 不存在於這台機器時 softFail（log 後回 true）。
 */
async function runConsumerSync(cwd) {
  log(`  ▸ patch clade-managed npm scripts`)
  await patchHubScripts(cwd)

  log(`  ▸ sync-rules`)
  try {
    await execFile('node', [SYNC_RULES_SCRIPT], { cwd, maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    log(`    ✘ sync-rules failed: ${(err.stderr || err.message || '').toString().split('\n')[0]}`)
    return false
  }

  // --force: vendor is a strict mirror; consumer-local edits to vendor scripts must lose,
  // otherwise hub.json bumps while vendor stays on the prior version.
  if (existsSync(SYNC_VENDOR_SCRIPT)) {
    log(`  ▸ sync-vendor --force`)
    try {
      await execFile('node', [SYNC_VENDOR_SCRIPT, '--force'], { cwd, maxBuffer: 16 * 1024 * 1024 })
    } catch (err) {
      log(
        `    ✘ sync-vendor failed: ${(err.stderr || err.message || '').toString().split('\n')[0]}`,
      )
      return false
    }
  } else {
    log(`  ▸ sync-vendor — script 不存在於 ${SYNC_VENDOR_SCRIPT}，略過`)
  }

  // Phase 5 (Q2): register clade-regenerate git merge driver + .gitattributes
  // block for LOCKED projection JSON files. Idempotent — re-runs cheaply.
  await ensureCladeRegenerateDriver(cwd)

  // Per-consumer sanitization：consumer 在 registry/consumers.json 自帶
  // sanitization_profile 才會跑（公開散播路徑：starter / clade-template fork
  // / 其他公開 mirror）。
  //
  // 在 sync-to-agents 前對 .claude/ 內 hub-state 列管檔案套用 sanitizeText
  // (marker strip + consumer name redact + personal redact)。後續
  // sync-to-agents 讀已 sanitize 的 .claude/ 投影到 .agents/.codex/，自然帶
  // sanitized 內容。**不**重跑 sync-rules（會把 clade 原始檔再寫回，循環覆蓋
  // sanitize 成果）。
  const sanitizationProfile = getConsumerSanitizationProfile(cwd)
  if (sanitizationProfile) {
    log(`  ▸ consumer-sanitize hub-state files`)
    await runConsumerSanitization(cwd, sanitizationProfile)
  }

  if (!existsSync(SYNC_TO_AGENTS_SCRIPT)) {
    log(`  ▸ sync-to-agents — script 不存在於 ${SYNC_TO_AGENTS_SCRIPT}，略過`)
    return true
  }

  log(`  ▸ sync-to-agents`)
  try {
    await execFile('node', [SYNC_TO_AGENTS_SCRIPT], { cwd, maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    log(
      `    ✘ sync-to-agents failed: ${(err.stderr || err.message || '').toString().split('\n')[0]}`,
    )
    return false
  }

  await migrateRenamedVendorPaths(cwd)

  await runConsumerFormat(cwd)

  return true
}

/**
 * 處理 vendor 路徑改名後 consumer 端遺留的舊路徑。
 *
 * 觸發場景：clade 把 `vendor/scripts/<old>/` 改名為 `vendor/scripts/<new>/`，
 * 或 consumer-side data file（例如 `<old>.config.json`）改名。
 * sync-vendor 已經把新路徑內容寫好（對 dir 而言）；但舊路徑還在 consumer
 * worktree 裡（sync-vendor 不會主動刪 source 已經消失的路徑）。
 *
 * 順序（任意中間態都不會打破 hook）：
 *   1) sync-vendor 已寫好新路徑（caller 保證在此之前已跑；只對 dir kind 有效）
 *   2) 改 .claude/settings.json hook command 內的舊路徑字串為新路徑
 *   3) 處理舊路徑：
 *        - dir kind：刪舊路徑（tracked 用 git rm，untracked 用 fs.rm）
 *        - file kind：若新檔不存在則 git mv 舊檔到新位置（保留內容 + history）；
 *                     若新檔已存在則刪舊檔（避免雙寫）
 *
 * Idempotent：舊路徑不存在時整段 no-op。
 */
const RENAMED_VENDOR_PATHS = [
  { kind: 'dir', from: 'scripts/spectra-ux', to: 'scripts/spectra-advanced' },
  { kind: 'file', from: 'spectra-ux.config.json', to: 'spectra-advanced.config.json' },
]

async function migrateRenamedVendorPaths(consumerPath) {
  const pending = RENAMED_VENDOR_PATHS.filter((p) => existsSync(join(consumerPath, p.from)))
  if (pending.length === 0) return

  let gitTop = null
  try {
    const r = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd: consumerPath })
    gitTop = r.stdout.trim()
  } catch {
    // not a git repo — fall through to fs.rm path
  }

  const { rename } = await import('node:fs/promises')

  for (const { kind, from, to } of pending) {
    log(`  ▸ migrate vendor rename: ${from} → ${to}`)
    await rewriteSettingsHookPaths(consumerPath, from, to)
    const fromAbs = join(consumerPath, from)
    const toAbs = join(consumerPath, to)

    if (kind === 'file' && !existsSync(toAbs)) {
      // 新檔不存在 → git mv 保留內容 + history
      let moved = false
      if (gitTop) {
        try {
          await execFile('git', ['mv', '--', fromAbs, toAbs], { cwd: gitTop })
          moved = true
        } catch {
          // not tracked / mv failed — fall through to plain rename
        }
      }
      if (!moved) {
        await rename(fromAbs, toAbs)
      }
      log(`    ✓ moved ${from} → ${to}`)
      continue
    }

    // dir kind（或 file kind 但新檔已存在）→ 刪舊
    let removed = false
    if (gitTop) {
      try {
        await execFile('git', ['rm', '-rf', '--quiet', '--', fromAbs], { cwd: gitTop })
        removed = true
      } catch {
        // not tracked or git rm failed — fall through
      }
    }
    if (!removed) {
      await rm(fromAbs, { recursive: true, force: true })
    }
    log(`    ✓ removed legacy ${from}${kind === 'dir' ? '/' : ''}`)
  }
}

async function rewriteSettingsHookPaths(consumerPath, from, to) {
  const settingsPath = join(consumerPath, '.claude', 'settings.json')
  if (!existsSync(settingsPath)) return
  let raw
  try {
    raw = await readFile(settingsPath, 'utf8')
  } catch (err) {
    log(`    ⚠ 讀 .claude/settings.json 失敗: ${err.message.split('\n')[0]}`)
    return
  }
  if (!raw.includes(from)) return
  const updated = raw.split(from).join(to)
  // 驗證仍是合法 JSON 才寫回（避免 sed 產生破損結構）
  try {
    JSON.parse(updated)
  } catch (err) {
    log(`    ⚠ rewrite 後 settings.json 不是合法 JSON，回滾: ${err.message.split('\n')[0]}`)
    return
  }
  await writeFile(settingsPath, updated, 'utf8')
  log(`    ↻ .claude/settings.json: ${from} → ${to}`)
}

async function auditNoLegacyVendorPaths(consumers) {
  const violations = []
  for (const c of consumers) {
    for (const { from } of RENAMED_VENDOR_PATHS) {
      if (existsSync(join(c.path, from))) {
        violations.push({ consumer: c.path, path: from })
      }
    }
  }
  if (violations.length === 0) return
  log('')
  log(`⚠ Audit: legacy vendor 路徑殘留（migration 未生效）：`)
  for (const v of violations) log(`  - ${v.consumer}/${v.path}`)
  log(`  排查：手動 git rm -rf 該目錄並 commit；或重跑 propagate（確認 sync-vendor 有跑）`)
}

/**
 * 對帶 sanitization_profile 的 consumer 套用 sanitization：讀 .hub-state.json
 * checksums 列出所有 clade-managed 檔案、逐檔 `sanitizeText(text, { profile })`、
 * 有變動則寫回（DRY_RUN 不寫）。
 *
 * Profile 由 `getConsumerSanitizationProfile(cwd)` 從 `registry/consumers.json`
 * 查得；caller 確保 non-null 才進入此函式。
 *
 * Warning surface：unbalanced marker / 殘留 forbidden token 都印到 stderr，
 * 不擋流程（讓使用者在散播完看 audit 補修）。
 */
async function runConsumerSanitization(cwd, profile) {
  const stateAbs = join(cwd, '.claude', '.hub-state.json')
  if (!existsSync(stateAbs)) {
    log(`    (skip — no .hub-state.json yet; sync-rules 首次寫入後才會存在)`)
    return
  }
  let state
  try {
    state = JSON.parse(await readFile(stateAbs, 'utf8'))
  } catch (err) {
    log(`    ⚠ .hub-state.json parse 失敗：${err.message.split('\n')[0]}`)
    return
  }
  const checksums = state?.checksums || {}
  const entries = Object.keys(checksums)
  let changed = 0
  let skipped = 0
  const warnings = []

  for (const rel of entries) {
    const abs = join(cwd, '.claude', rel)
    if (!existsSync(abs)) {
      skipped += 1
      continue
    }
    let text
    try {
      text = await readFile(abs, 'utf8')
    } catch {
      skipped += 1
      continue
    }
    const result = sanitizeText(text, { profile })
    for (const w of result.warnings) warnings.push(`${rel}: ${w}`)
    if (!result.changed) continue
    changed += 1
    if (DRY_RUN) continue
    // LOCKED projection 是 chmod 444 — 先放權限再寫回再 lock。對齊
    // sync-rules.mjs 的 write 路徑（read-only 檔覆寫 idiom）。
    await chmod(abs, 0o644).catch(() => {})
    await writeFile(abs, result.output, 'utf8')
    await chmod(abs, 0o444).catch(() => {})
  }

  // 第二輪 audit：寫回後再 grep 一次，發現 sanitize rule 沒蓋到的殘留就 warn
  // （audit-clade-leak.mjs 散播後也會跑相同 audit；這層是早期 surface）
  if (!DRY_RUN) {
    const post = await detectPostSanitizationLeak(cwd, entries, profile)
    for (const hit of post) warnings.push(`${hit.rel}: residual ${hit.tokens.join(', ')}`)
  }

  const dryTag = DRY_RUN ? ' (dry-run, no writes)' : ''
  log(`    ${changed} sanitized / ${skipped} skipped / ${entries.length} total${dryTag}`)
  for (const msg of warnings) {
    process.stderr.write(`    ⚠ consumer-sanitize: ${msg}\n`)
  }
}

async function detectPostSanitizationLeak(cwd, entries, profile) {
  const hits = []
  for (const rel of entries) {
    const abs = join(cwd, '.claude', rel)
    if (!existsSync(abs)) continue
    let text
    try {
      text = await readFile(abs, 'utf8')
    } catch {
      continue
    }
    const tokens = detectForbiddenTokens(text, { profile })
    if (tokens.length > 0) hits.push({ rel, tokens })
  }
  return hits
}

/**
 * 跑 consumer 的 format script（若存在）對齊 patchHubScripts / sync-rules /
 * sync-to-agents 寫入檔案的格式，避免 consumer CI format:check 紅燈。
 * Best-effort：找不到 package.json / 沒 format script / format 失敗都不阻擋 commit。
 */
async function runConsumerFormat(cwd) {
  const pkgPath = join(cwd, 'package.json')
  if (!existsSync(pkgPath)) return
  let pkg
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  } catch {
    return
  }
  if (!pkg.scripts?.format) return

  const pm = detectPackageManager(cwd)
  log(`  ▸ format (${pm} run format — 對齊 consumer formatter)`)
  try {
    await execFile(pm, ['run', 'format'], { cwd, maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    log(
      `    ⚠ format 失敗（不阻擋 commit）: ${(err.stderr || err.message || '').toString().split('\n')[0]}`,
    )
  }
}

function detectPackageManager(cwd) {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(cwd, 'bun.lockb'))) return 'bun'
  return 'npm'
}

/**
 * 偵測 dirty WT，預設 auto-stash（含 untracked），讓 propagate 能繼續。
 * 回傳 stash tag（給 maybeUnstash 使用）；clean WT 回 null。
 * `--no-stash` 模式 dirty 時 throw 'dirty-skip' 給 caller 改回舊 skip 行為。
 */
async function maybeStash(gitTop, targetVersion) {
  const status = await runGit(gitTop, ['status', '--porcelain'])
  if (status.stdout.trim().length === 0) return null

  if (NO_STASH) {
    log(`  ⚠ working tree dirty — skip (--no-stash)`)
    throw new Error('dirty-skip')
  }

  // Visibility：在 stash 前先列出要被 stash 的 untracked 檔案數與 sample。
  // 動機：2026-05-08 D-pattern adopt session 用戶把整晚 untracked SQL migrations 與 drain util
  // 一起被 stash，後因 pop 失敗 + 用戶 reset --hard + clean -fd 清掉，丟失整晚 dev work
  // （靠 git fsck --lost-found 救回 dangling stash commits）。
  // 列出讓 user 在 stash 前看到「要被收進 stash 的有什麼」，避免後續 pop 失敗時誤判。
  const lines = status.stdout.split('\n').filter(Boolean)
  const untracked = lines.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3))
  const tracked = lines.length - untracked.length
  if (untracked.length > 0) {
    log(`  ⚠ 將 stash ${tracked} 個 tracked 變更 + ${untracked.length} 個 untracked 檔案：`)
    const sample = untracked.slice(0, 5)
    for (const p of sample) log(`       ${p}`)
    if (untracked.length > sample.length)
      log(`       ... (+${untracked.length - sample.length} 個)`)
  }

  const stashTag = `clade-propagate-v${targetVersion}-${Date.now()}`
  if (DRY_RUN) {
    log(`  --dry-run; would auto-stash '${stashTag}' (含 untracked)`)
    return stashTag
  }
  log(`  ⚠ working tree dirty — auto-stashing as '${stashTag}'`)
  try {
    await runGit(gitTop, ['stash', 'push', '-u', '-m', stashTag])
    return stashTag
  } catch (err) {
    log(`  ✘ stash failed: ${err.message.split('\n')[0]}`)
    throw new Error('dirty-skip')
  }
}

/**
 * 把 maybeStash 推進去的 user WIP pop 回來。Pop 衝突 → 保留 stash 不阻擋
 * propagate（commit/push 已成功），印詳細指令讓使用者自解。
 */
async function maybeUnstash(gitTop, stashTag) {
  if (!stashTag) return
  if (DRY_RUN) {
    log(`  --dry-run; would git stash pop`)
    return
  }
  try {
    await runGit(gitTop, ['stash', 'pop'])
    log(`  ↺ auto-stash popped`)
  } catch (err) {
    log(`  ⚠ stash pop 衝突 — user WIP 仍保留為 stash（label '${stashTag}'）`)
    log(`  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
    log(`  ⚠ 你的 untracked / 變更已安全保留在 stash — 切勿執行下列指令：`)
    log(`       git stash drop                    ✘ 會丟掉 stash 內容（雖可 git fsck 救）`)
    log(`       git reset --hard                  ✘ 會清掉 working tree 變更`)
    log(`       git clean -fd                     ✘ 會清掉 untracked 檔案`)
    log(`     若已誤刪 stash：cd ${gitTop} && git fsck --lost-found  → 找 dangling commit 撈回`)
    log(`  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
    const unmerged = await listUnmergedPaths(gitTop)
    if (unmerged.length > 0) {
      log(`     實際衝突檔案（${unmerged.length}）：`)
      for (const p of unmerged) log(`       ${p}`)
      log(
        `     解法：cd ${gitTop} && 對上面每個檔 git add（若 worktree 已乾淨）或手動解 marker 後 git add，再 git stash drop ${describeStashRef(stashTag)}`,
      )
    } else {
      log(
        `     解法：cd ${gitTop} && git status  →  解 unmerged paths  →  git stash drop ${describeStashRef(stashTag)}`,
      )
    }
    log(`     ${err.message.split('\n')[0]}`)
  }
}

async function listUnmergedPaths(gitTop) {
  try {
    const r = await runGit(gitTop, ['status', '--porcelain'])
    return r.stdout
      .split('\n')
      .filter((line) => /^(UU|AA|DU|UD|AU|UA|DD) /.test(line))
      .map((line) => line.slice(3))
  } catch {
    return []
  }
}

/**
 * `.claude/hub.json` 與 `.claude/.hub-state.json` 是 clade 中央倉的權威 plumbing —
 * user 不應該手動編輯。任何 dirty / unmerged 狀態都是先前 propagate 失敗殘留，
 * 應在 stash 之前無條件 reset 到 HEAD，避免：
 *   1) auto-stash 把 dirty/UU 版的 plumbing 包進 stash → pop 必衝突
 *   2) 衝突 marker 寫進 hub.json → JSON.parse 失敗 → plugin sync 永遠 skip
 *   3) 多輪 propagate 進入 whack-a-mole 迴圈
 *
 * 安全性：plumbing 內容由本次 propagate 馬上覆寫（manifest.version + sync-rules），
 * reset 不會丟掉任何有意義的 user 修改。
 */
async function resetCladePlumbing(gitTop) {
  const PLUMBING = ['.claude/hub.json', '.claude/.hub-state.json']
  // dry-run 回報「會 reset 哪些」但不實際 checkout
  if (DRY_RUN) {
    const wouldReset = []
    for (const f of PLUMBING) {
      try {
        await runGit(gitTop, ['cat-file', '-e', `HEAD:${f}`])
        wouldReset.push(f)
      } catch {
        // not in HEAD
      }
    }
    return wouldReset
  }
  const reset = []
  for (const f of PLUMBING) {
    try {
      await runGit(gitTop, ['checkout', 'HEAD', '--', f])
      reset.push(f)
    } catch {
      // file may not exist in HEAD（首次 init 等）— ignore
    }
  }
  return reset
}

/**
 * v0.3.49 延伸：除了 plumbing（hub.json / .hub-state.json）外，所有 banner 含
 * `🔒 LOCKED — managed by clade` 的投影檔（`.claude/rules/*.md`、`.claude/skills/*`、
 * `.claude/hooks/*`、`.claude/agents/*`、`.claude/commands/*`）也屬 clade 中央倉的
 * 權威產物 — user 不應該手動編輯。
 *
 * v0.3.45 plumbing reset 後仍踩到場景：user 在 consumer 端對投影檔做 staged 改動
 * （例：發現範例不一致就臨時 staged 等之後 commit）。propagate auto-stash → sync 寫新版
 * → stash pop 因 base mismatch 衝突 → UU。每次 propagate 都重新爆。
 *
 * Fix：auto-stash 之前先 reset 所有 LOCKED 投影檔到 HEAD（對齊 plumbing 風格）。
 * Reset 前對 dirty target emit warning，提示 reflog 30 天可救 + governance（先回 clade 改）。
 */
async function resetCladeManagedProjections(gitTop) {
  const LOCKED_BANNER = '🔒 LOCKED — managed by clade'
  // .agents/ .codex/ 是 sync-to-agents（user-global script）寫的 derived 投影；
  // 自 ~/.claude/scripts/sync-to-agents.mjs 起注入 LOCKED_BANNER_SIGNATURE，
  // 兩個 signature 字串一致，collectLockedFiles 可以一視同仁偵測。
  // 過去這兩個目錄逃出 auto-reset 範圍，導致 derived UU 被 auto-stash 包進 pop 後
  // 重生 conflict（whack-a-mole）。
  const SCAN_DIRS = [
    '.claude/rules',
    '.claude/skills',
    '.claude/hooks',
    '.claude/agents',
    '.claude/commands',
    '.agents',
    '.codex',
  ]
  const SCAN_EXT_RE = /\.(md|sh|mjs|cjs|js|ts|tsx|json|yaml|yml)$/

  const targets = []
  for (const dir of SCAN_DIRS) {
    const fullDir = join(gitTop, dir)
    if (!existsSync(fullDir)) continue
    await collectLockedFiles(fullDir, gitTop, LOCKED_BANNER, SCAN_EXT_RE, targets)
  }

  if (targets.length === 0) return { reset: [], warned: [] }

  // 對 dirty/staged target emit warning（governance: consumer 不該改投影檔）
  const status = await runGit(gitTop, ['status', '--porcelain'])
  const targetSet = new Set(targets)
  const warned = []
  for (const line of status.stdout.split('\n')) {
    if (line.length < 4) continue
    const path = line.slice(3).split(' -> ').pop()
    if (targetSet.has(path)) warned.push({ code: line.slice(0, 2), path })
  }

  // dry-run 不實際 checkout，但回報「會 reset 哪些」讓 caller 印 log
  if (DRY_RUN) return { reset: targets, warned }

  // reset 所有 target 到 HEAD（git checkout 對 chmod 444 LOCKED 檔仍能寫，git 只看 index mode）；
  // 不在 HEAD 的 target（首次散播 / consumer 還沒 commit）改成砍掉，讓後續 sync 重寫乾淨副本，
  // 避免遺留 dirty 檔被 auto-stash -u 包進去 → pop AA conflict（TD-005 recurrence root cause）。
  const reset = []
  for (const f of targets) {
    const outcome = await resetOrRemovePath(gitTop, f)
    if (outcome !== 'noop') reset.push(f)
  }
  return { reset, warned }
}

/**
 * TD-005 fix：除了 `.claude/*` LOCKED 投影檔外，sync-vendor 散播的檔案
 * （`scripts/review-gui.mts`、`scripts/audit-ux-drift.mts`、`scripts/spectra-advanced/*`、
 * `scripts/pre-commit/*`、`scripts/pre-push/*`、`vendor/snippets/manual-review-enforcement/*`、
 * `.github/actions/<name>/*`、utils/assert-never.ts）也屬 clade 中央倉的權威產物。
 *
 * 場景：consumer 對 `scripts/review-gui.mts` 有 dirty 改動，跑 propagate：
 *   1) main flow auto-stash 把 dirty review-gui.mts 包進 stash
 *   2) sync-vendor --force 寫中央倉最新版到 working tree
 *   3) stash pop 試圖把 user 改動套回 HEAD-changed 檔 → 3-way merge 失敗 → UU
 *
 * Fix：對齊 resetCladeManagedProjections 的風格，auto-stash 前先 reset vendor targets 到 HEAD。
 * 對 dirty target 先 dump rescue patch（30 天逃生口）再 reset，governance：consumer 端不該改
 * vendor 散播檔（先回 clade source 改、再 propagate）。
 */
async function resetCladeManagedVendorTargets(gitTop, consumerPath, manifest) {
  let vendorTargets
  try {
    vendorTargets = await listVendorTargets({
      consumerRoot: consumerPath,
      cladeRoot: repoRoot,
      manifest,
    })
  } catch {
    return { reset: [], warned: [], rescuePath: null }
  }

  const relPaths = []
  for (const t of vendorTargets) {
    const rel = relative(gitTop, t.dest)
    if (!rel || rel.startsWith('..')) continue
    relPaths.push(rel)
  }
  if (relPaths.length === 0) return { reset: [], warned: [], rescuePath: null }

  // 對 dirty/staged target emit warning（governance: consumer 不該改 vendor 散播檔）
  const status = await runGit(gitTop, ['status', '--porcelain'])
  const targetSet = new Set(relPaths)
  const warned = []
  for (const line of status.stdout.split('\n')) {
    if (line.length < 4) continue
    const path = line.slice(3).split(' -> ').pop()
    if (targetSet.has(path)) warned.push({ code: line.slice(0, 2), path })
  }

  // 先 dump rescue patch 再 reset（給 30 天逃生口；reflog 同樣保留）。dry-run 不寫實檔
  let rescuePath = null
  if (warned.length > 0 && !DRY_RUN) {
    rescuePath = await dumpRescuePatch(
      gitTop,
      consumerPath,
      warned.map((w) => w.path),
      'main-flow-vendor',
    )
  }

  // dry-run 不實際 checkout，但回報 warned/reset 內容讓 caller 印 log
  if (DRY_RUN) return { reset: relPaths, warned, rescuePath }

  // 不在 HEAD 的 target（首次散播 / consumer 還沒 commit）改成砍掉，讓 sync-vendor --force
  // 寫乾淨副本，避免 dirty 檔被 auto-stash -u 包進去 → pop AA conflict (TD-005 recurrence).
  const reset = []
  for (const f of relPaths) {
    const outcome = await resetOrRemovePath(gitTop, f)
    if (outcome !== 'noop') reset.push(f)
  }
  return { reset, warned, rescuePath }
}

async function collectLockedFiles(dir, gitTop, banner, extRe, into) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      await collectLockedFiles(full, gitTop, banner, extRe, into)
    } else if (e.isFile() && extRe.test(e.name)) {
      try {
        const content = await readFile(full, 'utf8')
        // 只看前 2KB 找 banner（投影檔 banner 都在前 frontmatter / 開頭幾行）
        if (content.slice(0, 2048).includes(banner)) {
          const rel = full.startsWith(gitTop + '/') ? full.slice(gitTop.length + 1) : full
          into.push(rel)
        }
      } catch {
        // skip unreadable（chmod 000 / broken symlink 等）
      }
    }
  }
}

function describeStashRef(stashTag) {
  return `stash@{N} (label '${stashTag}')`
}

async function runGit(cwd, argv) {
  return execFile('git', argv, { cwd })
}

function log(m) {
  process.stdout.write(m + '\n')
}
function fail(m) {
  process.stderr.write(`[clade propagate] ${m}\n`)
  process.exit(1)
}

export { migrateRenamedVendorPaths, auditNoLegacyVendorPaths, RENAMED_VENDOR_PATHS }

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`[clade propagate] ${err.stack || err.message}\n`)
    process.exit(1)
  })
}
