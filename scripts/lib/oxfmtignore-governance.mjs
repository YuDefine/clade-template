/**
 * Clade-managed `.oxfmtignore` governance.
 *
 * 為什麼需要這個：
 * - vite-plus 0.1.21 / oxfmt 0.48 的 `vite.config.ts` `fmt.ignorePatterns`
 *   與 `.oxfmtrc.json` `ignorePatterns` 欄位**不會被套用到 file walking**
 *   （已驗證 bug，2026-05 重驗）。
 * - oxfmt 只接受 `.gitignore` / `.prettierignore` 作為預設 fallback
 *   ignore-file source，或透過 `--ignore-path PATH` 顯式指定。
 * - clade-managed LOCKED projections（`.claude/rules/`、`.claude/skills/`、
 *   `.claude/hooks/`、`.claude/agents/`、`.claude/commands/`、`.agents/`、
 *   `.codex/`）是 chmod 444，oxfmt 走訪到時試圖寫入會失敗，被報成
 *   format issue，讓 `pnpm vp fmt --check` / `pnpm check` 紅燈。
 * - 把 LOCKED 路徑放 `.gitignore` 不行（這些檔本來就被 git 追蹤）。
 * - `code-style.md` rule 已禁用 `.prettierignore`（避免與 prettier 強連結
 *   + IDE prettier 擴充誤觸發），所以走「`.oxfmtignore` + 所有 vp fmt
 *   調用入口顯式 `--ignore-path .oxfmtignore`」路線。
 *
 * 這份 lib 在 `pnpm hub:bootstrap` / `pnpm hub:sync` / `init-consumer`
 * 時被呼叫，職責：
 *   1. 確保 consumer 端 `.oxfmtignore` 存在且含 LOCKED projections 條目
 *   2. 主動刪除舊 `.prettierignore`（self-healing migration from v0.3.x）
 */

import { existsSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const CLADE_OXFMTIGNORE_HEADER = '# Clade-managed LOCKED projections (ignored by oxfmt)'
export const CLADE_OXFMTIGNORE_NOTE =
  '# Pass --ignore-path .oxfmtignore to all vp fmt invocations. oxfmt does not auto-detect this filename.'
export const CLADE_OXFMTIGNORE_ENTRIES = [
  '.claude/rules/',
  '.claude/skills/',
  '.claude/hooks/',
  '.claude/agents/',
  '.claude/commands/',
  '.agents/',
  '.codex/',
]

export async function ensureCladeOxfmtIgnore({ consumerRoot, dryRun = false, log = () => {} }) {
  const dest = join(consumerRoot, '.oxfmtignore')
  const legacy = join(consumerRoot, '.prettierignore')
  const content = existsSync(dest) ? await readFile(dest, 'utf8') : ''
  const missing = CLADE_OXFMTIGNORE_ENTRIES.filter((entry) => !hasLine(content, entry))
  const hasLegacy = existsSync(legacy)

  log(`▸ patch .oxfmtignore (Clade LOCKED projections)`)
  if (missing.length === 0 && !hasLegacy) {
    log(`  already ok`)
    return { changed: false, missing, removedLegacy: false }
  }

  if (missing.length > 0) log(`  add ${missing.join(', ')}`)
  if (hasLegacy) log(`  remove legacy .prettierignore`)
  if (dryRun) return { changed: true, missing, removedLegacy: hasLegacy }

  if (missing.length > 0) {
    await writeFile(dest, appendOxfmtIgnoreEntries(content, missing), 'utf8')
  }
  if (hasLegacy) {
    await unlink(legacy)
  }
  return { changed: true, missing, removedLegacy: hasLegacy }
}

function hasLine(content, expected) {
  return content.split(/\r?\n/).some((line) => line.trim() === expected)
}

function appendOxfmtIgnoreEntries(content, entries) {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const additions = []

  if (!lines.some((line) => line.trim() === CLADE_OXFMTIGNORE_HEADER)) {
    additions.push(CLADE_OXFMTIGNORE_HEADER)
    additions.push(CLADE_OXFMTIGNORE_NOTE)
  }
  additions.push(...entries)

  let next = normalized
  if (next.length > 0 && !next.endsWith('\n')) next += '\n'
  if (next.trim().length > 0) next += '\n'
  return `${next}${additions.join('\n')}\n`
}
