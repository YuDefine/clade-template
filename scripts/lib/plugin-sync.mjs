/**
 * plugin-sync.mjs — Claude Code plugin 升版/audit 共用工具
 *
 * 三個責任：
 *   1. pluginsFromManifest(manifest) — 從 manifest 推導要動的 plugin 清單
 *      （hub-core 永遠裝；其他依 manifest.modules 推）
 *   2. readInstalledPlugins(consumerPath) — 讀 installed_plugins.json
 *      （位置依 $CLAUDE_CONFIG_DIR，fallback ~/.claude），
 *      過濾出該 consumer scope=project 的 @clade plugin 鎖版
 *   3. auditPluginDrift(...) — 算每個預期 plugin 的 from→to 差距
 *   4. updatePluginsForConsumer(...) — 跑 `claude plugin update <name>@clade --scope project`
 *
 * propagate.mjs / sync-plugins.mjs / bootstrap-hub.mjs 共用此 lib，
 * 避免 plugin 名稱推導跟 Claude Code CLI 呼叫散在多處重複實作。
 *
 * 失敗策略：update 單一 plugin 失敗只 log warning 不丟，讓主流程繼續，
 * 由 caller 看 summary 決定是否視為硬錯。
 */

import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)

export function getInstalledPluginsPath() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(configDir, 'plugins', 'installed_plugins.json')
}
export const DEFAULT_MARKETPLACE = 'clade'

// 預設 1（序列）。`claude plugin update/install/uninstall` 寫的是全域單檔
// `~/.claude/plugins/installed_plugins.json`，並行寫會在 CLI 內部 file lock
// contention，實測 cap=4 比 cap=1 慢 ~25%（wallclock 上升、CPU usage 反降）。
// 留 env override 給未來 CLI 加 batch API 時可重新評估。詳見 TD-115。
const DEFAULT_PLUGIN_CONCURRENCY = 1

function resolvePluginConcurrency() {
  const raw = process.env.CLADE_PLUGIN_CONCURRENCY
  if (!raw) return DEFAULT_PLUGIN_CONCURRENCY
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PLUGIN_CONCURRENCY
  return Math.floor(n)
}

async function runWithConcurrency(items, worker, limit) {
  const cap = Math.max(1, Math.min(limit, items.length))
  const results = Array.from({ length: items.length })
  let cursor = 0
  async function lane() {
    while (cursor < items.length) {
      const i = cursor++
      results[i] = await worker(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: cap }, lane))
  return results
}

/**
 * 從 manifest（hub.json / .claude/hub.json 解析後物件）推導 plugin 清單。
 * 約定：plugin 命名為 `hub-<group>-<variant>`；hub-core 永遠裝。
 */
export function pluginsFromManifest(manifest) {
  const list = ['hub-core']
  for (const [group, value] of Object.entries(manifest?.modules || {})) {
    const variants = Array.isArray(value) ? value : [value]
    for (const v of variants) {
      if (v) list.push(`hub-${group}-${v}`)
    }
  }
  return list
}

/**
 * 讀 installed_plugins.json，回傳 Map<pluginName, { version, installPath, scope }>
 * 只篩 scope=project 且 projectPath 等於 consumerPath（resolve 後比對）。
 */
export async function readInstalledPlugins(consumerPath, marketplace = DEFAULT_MARKETPLACE) {
  const path = getInstalledPluginsPath()
  if (!existsSync(path)) return new Map()
  let json
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return new Map()
  }
  const target = resolve(consumerPath)
  const suffix = `@${marketplace}`
  const out = new Map()
  for (const [key, entries] of Object.entries(json.plugins || {})) {
    if (!key.endsWith(suffix)) continue
    const name = key.slice(0, -suffix.length)
    if (!Array.isArray(entries)) continue
    const match = entries.find(
      (e) => e?.scope === 'project' && e?.projectPath && resolve(e.projectPath) === target,
    )
    if (match) {
      out.set(name, { version: match.version, installPath: match.installPath, scope: match.scope })
    }
  }
  return out
}

/**
 * 計算 consumer 的 plugin drift。
 * 回傳 { plugins: string[], drift: { plugin, from, to, status }[] }
 * status:
 *   'aligned' — 鎖版 = targetVersion
 *   'drift'   — 鎖版 != targetVersion（要升）
 *   'missing' — 沒有任何 entry（要 install，不是 update）
 */
export async function auditPluginDrift({
  consumerPath,
  manifest,
  targetVersion,
  marketplace = DEFAULT_MARKETPLACE,
}) {
  const plugins = pluginsFromManifest(manifest)
  const installed = await readInstalledPlugins(consumerPath, marketplace)
  const drift = plugins.map((name) => {
    const cur = installed.get(name)
    if (!cur) return { plugin: name, from: null, to: targetVersion, status: 'missing' }
    if (cur.version === targetVersion) {
      return { plugin: name, from: cur.version, to: targetVersion, status: 'aligned' }
    }
    return { plugin: name, from: cur.version, to: targetVersion, status: 'drift' }
  })
  return { plugins, drift }
}

/**
 * 對 consumer 跑 claude plugin update 或 install。
 *
 * `plugins` 接受兩種 shape，向下相容：
 * - **舊 shape**：string[] — 一律走 `plugin update`（給尚未升級的 caller）
 * - **新 shape**：Array<{ name, status }> — `status === 'missing'` 走
 *   `plugin install`，其餘走 `plugin update`。claude CLI 對沒裝過的
 *   plugin 不允許 `update`，必須先 install（v1.3.122 fix）。
 *
 * @param {object} opts
 * @param {string} opts.consumerPath  consumer repo 路徑（cwd，讓 --scope project 對到對的 consumer）
 * @param {Array<string | { name: string, status?: string }>} opts.plugins
 * @param {string} [opts.marketplace] 預設 'clade'
 * @param {boolean} [opts.dryRun]     true 只印不做
 * @param {(m:string)=>void} [opts.log]
 * @param {string} [opts.claudeBin]   預設 'claude'
 * @returns {Promise<{ updated: string[], installed: string[], failed: string[], skipped: string[] }>}
 */
export async function updatePluginsForConsumer({
  consumerPath,
  plugins,
  marketplace = DEFAULT_MARKETPLACE,
  dryRun = false,
  log = (m) => process.stdout.write(m + '\n'),
  claudeBin = 'claude',
}) {
  const updated = []
  const installed = []
  const failed = []
  const skipped = []

  if (dryRun) {
    for (const entry of plugins) {
      const name = typeof entry === 'string' ? entry : entry.name
      const status = typeof entry === 'string' ? 'drift' : entry.status || 'drift'
      const action = status === 'missing' ? 'install' : 'update'
      const ref = `${name}@${marketplace}`
      log(`    --dry-run; would: ${claudeBin} plugin ${action} ${ref} --scope project`)
      skipped.push(name)
    }
    return { updated, installed, failed, skipped }
  }

  const outcomes = await runWithConcurrency(
    plugins,
    async (entry) => {
      const name = typeof entry === 'string' ? entry : entry.name
      const status = typeof entry === 'string' ? 'drift' : entry.status || 'drift'
      const action = status === 'missing' ? 'install' : 'update'
      const ref = `${name}@${marketplace}`
      try {
        await execFile(claudeBin, ['plugin', action, ref, '--scope', 'project'], {
          cwd: consumerPath,
        })
        return { name, action, ok: true }
      } catch (err) {
        const msg = (err.stderr || err.message || '').toString().split('\n')[0]
        log(`    ⚠ ${ref} ${action} failed: ${msg}`)
        return { name, action, ok: false }
      }
    },
    resolvePluginConcurrency(),
  )

  for (const o of outcomes) {
    if (!o.ok) failed.push(o.name)
    else if (o.action === 'install') installed.push(o.name)
    else updated.push(o.name)
  }
  return { updated, installed, failed, skipped }
}

/**
 * 偵測 claude CLI 是否可用。沒裝就跳過 plugin update（不擋主流程）。
 */
export async function hasClaudeCli(claudeBin = 'claude') {
  try {
    await execFile(claudeBin, ['--version'])
    return true
  } catch {
    return false
  }
}

/**
 * 找出 consumer 已裝但不在 manifest 推導清單內的 plugin（orphan）。
 *
 * 形成原因：consumer 改過 manifest.modules（例如 db-runtime: cf-workers → supabase-self-hosted），
 * 但舊 plugin 沒移除——Claude Code 不會自動清，會持續顯示舊 skill / hook。
 *
 * 回傳 [{ plugin, version, installPath }]。
 */
export async function findOrphanPlugins({
  consumerPath,
  manifest,
  marketplace = DEFAULT_MARKETPLACE,
}) {
  const expected = new Set(pluginsFromManifest(manifest))
  const installed = await readInstalledPlugins(consumerPath, marketplace)
  const orphans = []
  for (const [name, info] of installed) {
    if (!expected.has(name)) {
      orphans.push({ plugin: name, version: info.version, installPath: info.installPath })
    }
  }
  return orphans
}

/**
 * 對 consumer 跑 claude plugin uninstall 清掉 orphan plugin。
 *
 * @returns {Promise<{ uninstalled: string[], failed: string[], skipped: string[] }>}
 */
export async function uninstallOrphansForConsumer({
  consumerPath,
  orphans,
  marketplace = DEFAULT_MARKETPLACE,
  dryRun = false,
  log = (m) => process.stdout.write(m + '\n'),
  claudeBin = 'claude',
}) {
  const uninstalled = []
  const failed = []
  const skipped = []

  if (dryRun) {
    for (const { plugin: name } of orphans) {
      const ref = `${name}@${marketplace}`
      log(`    --dry-run; would: ${claudeBin} plugin uninstall ${ref} --scope project`)
      skipped.push(name)
    }
    return { uninstalled, failed, skipped }
  }

  const outcomes = await runWithConcurrency(
    orphans,
    async ({ plugin: name }) => {
      const ref = `${name}@${marketplace}`
      try {
        await execFile(claudeBin, ['plugin', 'uninstall', ref, '--scope', 'project'], {
          cwd: consumerPath,
        })
        return { name, ok: true }
      } catch (err) {
        const msg = (err.stderr || err.message || '').toString().split('\n')[0]
        log(`    ⚠ ${ref} uninstall failed: ${msg}`)
        return { name, ok: false }
      }
    },
    resolvePluginConcurrency(),
  )

  for (const o of outcomes) {
    if (o.ok) uninstalled.push(o.name)
    else failed.push(o.name)
  }
  return { uninstalled, failed, skipped }
}

/**
 * 格式化 orphan 報告（純 log 用）。
 */
export function formatOrphanReport(orphans) {
  if (orphans.length === 0) return []
  const namePad = Math.max(0, ...orphans.map((o) => o.plugin.length))
  return orphans.map(
    (o) => `  ✗ orphan   ${o.plugin.padEnd(namePad)}  v${o.version} (manifest 未列)`,
  )
}

/**
 * 把 audit 結果格式化成多行字串供 log 使用。
 * 一行一個 plugin: `  ✓ aligned  hub-core            v0.3.21`
 *                  `  ↻ drift    hub-framework-nuxt  0.1.1 → 0.3.21`
 *                  `  + missing  hub-foo             — → 0.3.21`
 */
export function formatDriftReport(drift) {
  const namePad = Math.max(0, ...drift.map((d) => d.plugin.length))
  return drift.map((d) => {
    const name = d.plugin.padEnd(namePad)
    if (d.status === 'aligned') return `  ✓ aligned  ${name}  v${d.to}`
    if (d.status === 'drift') return `  ↻ drift    ${name}  ${d.from} → ${d.to}`
    return `  + missing  ${name}  — → ${d.to}`
  })
}
