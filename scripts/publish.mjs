#!/usr/bin/env node

/**
 * publish.mjs — 中央倉發版
 *
 * Q7 拍板：所有 plugin 與 marketplace 共用一個版本號（整套對齊）。
 *
 * 用法：
 *   node scripts/publish.mjs <bump>
 *
 *   <bump> = patch | minor | major | <explicit-version>
 *   未帶 = patch
 *
 * 流程：
 *   1. 讀 .claude-plugin/marketplace.json 取當前版本
 *   2. 算下一版（semver bump）
 *   3. 寫入：
 *      - .claude-plugin/marketplace.json `metadata.version`
 *      - plugins/<name>/.claude-plugin/plugin.json `version`
 *   4. git add + commit + tag v<version>
 *   5. 不 push（使用者自己 push）
 *
 * 預設要求：working tree 乾淨。
 *
 * Dirty 處理（v1.3.24+，防 untracked 被誤清）：
 *   - 預設 dirty → fail，但 fail message 列具體 modified / untracked 檔案 + 警告
 *     untracked 可能是並行 session WIP、提示用 git stash 而非 git clean
 *   - `--stash-untracked`：自動 `git stash push -u -m '<label>'`，publish 完 auto-pop
 *     pop 失敗保留 stash + 警告 SOP（user 自行 resolve）
 *   - `--allow-dirty`：強制跳過 check（dirty 內容會被 git add -A 一起進 publish commit）
 *
 * 為什麼這條治根 path 重要：
 *   多 session 並行開發時，untracked 檔（pitfalls KB / WIP doc 等）可能屬於別 session。
 *   為了讓 publish 過、跑 git clean -fd 會永久丟失別 session 的工作。
 *   fail message 明確警告「NEVER git clean」+ 提供 --stash-untracked 安全選項。
 */

import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { formatClaimsSummary, readActiveClaims } from '../vendor/scripts/claim-helper.mjs'

const execFile = promisify(execFileCb)
const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')

const args = process.argv.slice(2)
const bumpArg = args.find((a) => !a.startsWith('--')) || 'patch'
const ALLOW_DIRTY = args.includes('--allow-dirty')
const STASH_UNTRACKED = args.includes('--stash-untracked')
const DRY_RUN = args.includes('--dry-run')

const PUBLISH_STASH_TAG = `clade-publish-pre-${new Date().toISOString().replace(/[:.]/g, '-')}`
let publishStashCreated = false

async function main() {
  await scanCrossConsumerClaims()
  await ensureCleanOrAutoStash()

  const marketplacePath = join(repoRoot, '.claude-plugin', 'marketplace.json')
  const marketplace = JSON.parse(await readFile(marketplacePath, 'utf8'))
  const current = marketplace.metadata?.version
  if (!current) fail('marketplace.json metadata.version 缺')

  const next = computeNext(current, bumpArg)
  log(`版本：${current} → ${next}`)

  const targets = await collectVersionTargets()
  log(`bump targets: ${targets.length} 檔`)

  if (DRY_RUN) {
    log('--dry-run 結束')
    return
  }

  // 寫入 marketplace.json
  marketplace.metadata.version = next
  await writeJson(marketplacePath, marketplace)

  // 寫入每個 plugin.json
  for (const t of targets) {
    const j = JSON.parse(await readFile(t, 'utf8'))
    j.version = next
    await writeJson(t, j)
  }

  await syncHandoffVersion(next)

  // git add + commit + tag
  await git(['add', '-A'])
  await git(['commit', '-m', `🧹 chore: 發布 v${next}`])
  await git(['tag', `v${next}`])

  log(`✓ committed + tagged v${next}`)
  log(`下一步：git push && git push --tags`)
  log(`散播到 consumers：node scripts/propagate.mjs`)

  if (publishStashCreated) await autoPopStash()
}

async function scanCrossConsumerClaims() {
  const p = join(repoRoot, 'consumers.local')
  if (!existsSync(p)) return
  let raw
  try {
    raw = await readFile(p, 'utf8')
  } catch {
    return
  }
  const paths = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(/\s+/)[0])
  const reports = []
  for (const cp of paths) {
    try {
      const claims = readActiveClaims(cp)
      if (claims.length > 0) reports.push({ consumer: cp, claims })
    } catch {
      // best-effort scan; skip consumer dirs not present
    }
  }
  if (reports.length === 0) return
  const total = reports.reduce((n, r) => n + r.claims.length, 0)
  log('')
  log(`[publish] ⚠ 偵測到 ${total} 個跨 consumer active session claim：`)
  for (const r of reports) {
    log(`  ${r.consumer}`)
    log(formatClaimsSummary(r.claims))
  }
  log('')
  log('  publish + propagate 仍會繼續，但這些 session 對應的 worktree 應視為「別人在用」。')
  log(
    '  別 session 的 .clade/claims/ 路徑不會被 publish/propagate 動，但 active session WIP 仍可能被 propagate auto-stash 流程一起 stash。',
  )
  log('')
}

async function syncHandoffVersion(next) {
  const handoffPath = join(repoRoot, 'HANDOFF.md')
  if (!existsSync(handoffPath)) {
    log(`⚠️  HANDOFF.md 不存在，跳過版本同步`)
    return
  }
  const before = await readFile(handoffPath, 'utf8')
  const after = before
    .replace(/^(> Clade 版本: )v\d+\.\d+\.\d+/m, `$1v${next}`)
    .replace(/^(- 版本：`)v\d+\.\d+\.\d+(`)/m, `$1v${next}$2`)
  if (after === before) {
    log(`⚠️  HANDOFF.md 未找到版本字串可替換（top banner 或 §6 結構可能已改）`)
    return
  }
  await writeFile(handoffPath, after)
  log(`✓ HANDOFF.md 版本同步到 v${next}（banner + §6）`)
}

function computeNext(current, bump) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) return bump
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!m) fail(`current version 不是 semver：${current}`)
  let [, maj, min, pat] = m.map((x) => Number(x) || x)
  switch (bump) {
    case 'major':
      return `${Number(maj) + 1}.0.0`
    case 'minor':
      return `${maj}.${Number(min) + 1}.0`
    case 'patch':
      return `${maj}.${min}.${Number(pat) + 1}`
    default:
      fail(`unknown bump: ${bump}`)
  }
}

async function collectVersionTargets() {
  const list = []
  const pluginsDir = join(repoRoot, 'plugins')
  if (!existsSync(pluginsDir)) return list
  const entries = await readdir(pluginsDir, { withFileTypes: true })
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const p = join(pluginsDir, e.name, '.claude-plugin', 'plugin.json')
    if (existsSync(p)) list.push(p)
  }
  return list
}

async function writeJson(path, obj) {
  await writeFile(path, JSON.stringify(obj, null, 2) + '\n', 'utf8')
}

async function ensureCleanOrAutoStash() {
  if (ALLOW_DIRTY) return
  const { stdout } = await execFile('git', ['status', '--porcelain'], { cwd: repoRoot })
  const dirty = stdout.trim()
  if (!dirty) return

  const lines = dirty.split('\n').filter(Boolean)
  const untracked = lines.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3))
  const trackedChanges = lines.filter((l) => !l.startsWith('?? ')).map((l) => l.slice(3))

  if (STASH_UNTRACKED) {
    await autoStashAndContinue(untracked, trackedChanges)
    return
  }

  printDirtyDiagnosis(untracked, trackedChanges)
  fail(
    `working tree 不乾淨。處理方式（依風險高低）：\n` +
      `  1. 推薦：跑 --stash-untracked，自動 stash + pop（pop 失敗保留 stash 不丟資料）\n` +
      `  2. 或：先 git stash push -u -m 'before-publish-${new Date().toISOString().slice(0, 10)}'，publish 完後 git stash pop\n` +
      `  3. 或：確認屬於本 session 的工作 → git add + commit\n` +
      `  4. 或：--allow-dirty 強制跑（dirty 內容會被 git add -A 一起 commit，請先確認）\n` +
      `\n` +
      `⚠️  NEVER 跑 git clean -fd — 會永久清掉 untracked，若內容是並行 session WIP 就丟資料`,
  )
}

function printDirtyDiagnosis(untracked, trackedChanges) {
  if (trackedChanges.length > 0) {
    process.stderr.write(`\n[clade publish] tracked 變更 (${trackedChanges.length}):\n`)
    for (const p of trackedChanges.slice(0, 10)) process.stderr.write(`  M ${p}\n`)
    if (trackedChanges.length > 10)
      process.stderr.write(`  ... (+${trackedChanges.length - 10} 個)\n`)
  }
  if (untracked.length > 0) {
    process.stderr.write(
      `\n[clade publish] ⚠️ untracked 檔案 (${untracked.length}) — 可能是並行 session 的 WIP：\n`,
    )
    for (const p of untracked.slice(0, 10)) process.stderr.write(`  ?? ${p}\n`)
    if (untracked.length > 10) process.stderr.write(`  ... (+${untracked.length - 10} 個)\n`)
    process.stderr.write(`\n`)
  }
}

async function autoStashAndContinue(untracked, trackedChanges) {
  printDirtyDiagnosis(untracked, trackedChanges)
  log(`auto-stashing (含 untracked) 為 '${PUBLISH_STASH_TAG}'`)
  if (DRY_RUN) {
    log(`--dry-run; would: git stash push -u -m '${PUBLISH_STASH_TAG}'`)
    return
  }
  try {
    await execFile('git', ['stash', 'push', '-u', '-m', PUBLISH_STASH_TAG], { cwd: repoRoot })
    publishStashCreated = true
    log(`✓ stashed`)
  } catch (e) {
    fail(
      `auto-stash 失敗：${e.message}\n` +
        `為保護資料，publish 中止。請手動處理 working tree（建議：git stash push -u -m '<label>'）`,
    )
  }
}

async function autoPopStash() {
  if (DRY_RUN) {
    log(`--dry-run; would: git stash pop`)
    return
  }
  try {
    await execFile('git', ['stash', 'pop'], { cwd: repoRoot })
    log(`✓ stash popped (working tree 還原)`)
  } catch {
    process.stderr.write(
      `\n[clade publish] ⚠️ stash pop 衝突 — user WIP 仍保留為 stash '${PUBLISH_STASH_TAG}'\n` +
        `   查看：git stash show -p stash@{0}\n` +
        `   套回：git stash pop (resolve conflict manually)\n` +
        `   丟棄：git stash drop stash@{0} (確認內容後)\n` +
        `   ⚠️ NEVER 跑 git clean -fd — 會清掉 stash 還原前的 untracked 殘留\n`,
    )
  }
}

async function git(argv) {
  const r = await execFile('git', argv, { cwd: repoRoot })
  return r.stdout
}

function log(m) {
  process.stdout.write(m + '\n')
}
function fail(m) {
  process.stderr.write(`[clade publish] ${m}\n`)
  process.exit(1)
}

main().catch((err) => {
  process.stderr.write(`[clade publish] ${err.stack || err.message}\n`)
  process.exit(1)
})
