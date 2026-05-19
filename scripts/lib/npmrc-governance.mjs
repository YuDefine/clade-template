/**
 * Clade-managed `.npmrc` defaults.
 *
 * 為什麼需要這個：
 * - pnpm 10 的 `verify-deps-before-run` 預設 `install`：每次跑
 *   `pnpm <script>`，若 `node_modules/.modules.yaml` 對不上 `pnpm-lock.yaml`
 *   就自動跑 install。對 git pull 後忘了裝的場景是貼心，但對
 *   **長跑 server（如 `pnpm review:ui` / `pnpm dev`）ctrl+c 收場**
 *   會在退出時觸發一輪 install + clade postinstall（bootstrap-hub
 *   ~10s）+ prepare（vp / husky / nuxt prepare），對 user 是干擾。
 * - clade 的 `bootstrap-hub.mjs` postinstall 不算輕量，把這個 pnpm
 *   行為放大成可感的等待，痛源是 clade 自己造的，由 clade own 緩解。
 * - `warn` 仍保留「stale 提示」安全網，user 自己決定何時手動裝；CI
 *   走 `pnpm install --frozen-lockfile` 顯式安裝，不受影響。
 *
 * 設計：
 *   - 只在 key 不存在時新增（consumer 若手動寫了 `verify-deps-before-run=install`
 *     覆寫意圖明確，clade 不該改）
 *   - 不用 banner block，跟 gitignore-governance / oxfmtignore-governance
 *     的 append-only 模式對齊（hub:check 不檢、不算 LOCKED projection）
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const CLADE_NPMRC_HEADER = '# Clade-managed pnpm defaults'
export const CLADE_NPMRC_ENTRIES = [['verify-deps-before-run', 'warn']]

export async function ensureCladeNpmrc({ consumerRoot, dryRun = false, log = () => {} }) {
  const dest = join(consumerRoot, '.npmrc')
  const content = existsSync(dest) ? await readFile(dest, 'utf8') : ''
  const missing = CLADE_NPMRC_ENTRIES.filter(([key]) => !hasKey(content, key))

  log('▸ patch .npmrc (Clade pnpm defaults)')
  if (missing.length === 0) {
    log('  already ok')
    return { changed: false, missing }
  }

  log(`  add ${missing.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  if (dryRun) return { changed: true, missing }

  await writeFile(dest, appendNpmrcEntries(content, missing), 'utf8')
  return { changed: true, missing }
}

function hasKey(content, key) {
  const re = new RegExp(`^\\s*${escapeRegex(key)}\\s*=`, 'm')
  return re.test(content)
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function appendNpmrcEntries(content, entries) {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const additions = []

  if (!lines.some((line) => line.trim() === CLADE_NPMRC_HEADER)) {
    additions.push(CLADE_NPMRC_HEADER)
  }
  for (const [key, value] of entries) {
    additions.push(`${key}=${value}`)
  }

  let next = normalized
  if (next.length > 0 && !next.endsWith('\n')) next += '\n'
  if (next.trim().length > 0) next += '\n'
  return `${next}${additions.join('\n')}\n`
}
