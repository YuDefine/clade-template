#!/usr/bin/env node

/**
 * sync-plugins.mjs — 對單一 consumer 跑 plugin update / audit
 *
 * propagate.mjs 是「全 consumer 散播」入口；本 script 是 ad-hoc escape hatch，
 * 適用：
 *   - 只想對某個 consumer 升某幾個 plugin（不想動其他 consumer）
 *   - 想看單一 consumer 的 plugin drift（不跑寫入）
 *   - propagate 後個別 consumer plugin update 失敗，想單獨重試
 *
 * 用法：
 *   node scripts/sync-plugins.mjs <consumer-path>
 *     對該 consumer 把所有 hub-* plugin 升到 marketplace 最新版
 *
 *   node scripts/sync-plugins.mjs <consumer-path> --only hub-core
 *     只升指定 plugin（可重複 --only 加多個，或逗號分隔）
 *
 *   node scripts/sync-plugins.mjs <consumer-path> --audit-only
 *     只列鎖版差距 + orphan，不執行
 *
 *   node scripts/sync-plugins.mjs <consumer-path> --uninstall-orphans
 *     升版同時把 orphan（installed 但 manifest 未列）uninstall 掉
 *
 *   node scripts/sync-plugins.mjs <consumer-path> --dry-run
 *     列出會跑哪些 update / uninstall 但不執行
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  auditPluginDrift,
  findOrphanPlugins,
  formatDriftReport,
  formatOrphanReport,
  hasClaudeCli,
  pluginsFromManifest,
  uninstallOrphansForConsumer,
  updatePluginsForConsumer,
} from './lib/plugin-sync.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')

const argv = process.argv.slice(2)
const DRY_RUN = argv.includes('--dry-run')
const AUDIT_ONLY = argv.includes('--audit-only')
const UNINSTALL_ORPHANS = argv.includes('--uninstall-orphans')

// 收集 --only 參數（可重複出現，亦支援逗號分隔）
const onlyList = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--only' && argv[i + 1]) {
    onlyList.push(
      ...argv[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    i++
  }
}

const consumerArg = argv.find((a, i) => {
  if (a.startsWith('--')) return false
  if (i > 0 && argv[i - 1] === '--only') return false
  return true
})

if (!consumerArg)
  fail(
    '用法：node scripts/sync-plugins.mjs <consumer-path> [--only <plugin>] [--audit-only] [--dry-run]',
  )

const consumerPath = resolve(consumerArg)
const hubJsonPath = join(consumerPath, '.claude', 'hub.json')

if (!existsSync(consumerPath)) fail(`consumer path 不存在：${consumerPath}`)
if (!existsSync(hubJsonPath)) fail(`找不到 ${hubJsonPath}（不是 clade consumer？）`)

async function main() {
  const targetVersion = await readCentralVersion()
  const manifest = JSON.parse(await readFile(hubJsonPath, 'utf8'))

  log(`Consumer:        ${consumerPath}`)
  log(`hub.json:        v${manifest.version}`)
  log(`Marketplace:     v${targetVersion}`)
  log('')

  const { drift } = await auditPluginDrift({ consumerPath, manifest, targetVersion })

  let candidates = drift
  if (onlyList.length > 0) {
    const known = new Set(pluginsFromManifest(manifest))
    for (const name of onlyList) {
      if (!known.has(name)) {
        log(
          `⚠ --only ${name} 不在 manifest 推導的 plugin 清單中，仍嘗試 update（可能是手動裝的 plugin）`,
        )
      }
    }
    candidates = drift.filter((d) => onlyList.includes(d.plugin))
    // 補上 --only 中不在 manifest 推導出的條目（若使用者手動指定 hub-* 但 manifest 沒列）
    for (const name of onlyList) {
      if (!candidates.find((d) => d.plugin === name)) {
        candidates.push({ plugin: name, from: '?', to: targetVersion, status: 'drift' })
      }
    }
  }

  log('Plugin status:')
  for (const line of formatDriftReport(candidates)) log(line)

  // Orphan 偵測（不受 --only 限制；orphan 是 manifest-vs-installed，跟使用者選的範圍無關）
  const orphans = await findOrphanPlugins({ consumerPath, manifest })
  for (const line of formatOrphanReport(orphans)) log(line)
  log('')

  if (AUDIT_ONLY) {
    log('--audit-only: 不執行任何寫入')
    if (orphans.length > 0 && !UNINSTALL_ORPHANS) {
      log(`ℹ ${orphans.length} 個 orphan 已偵測到；加 --uninstall-orphans 才會清`)
    }
    return
  }

  if (!(await hasClaudeCli())) {
    fail('claude CLI 不在 PATH — 無法執行 plugin update / uninstall')
  }

  // 升版 / 安裝（status='missing' 走 install、'drift' 走 update）
  const needsUpdate = candidates.filter((d) => d.status !== 'aligned')
  let updateResult = { updated: [], installed: [], failed: [], skipped: [] }
  if (needsUpdate.length === 0) {
    log('✓ 全部對齊，無需 update')
  } else {
    log(`Syncing ${needsUpdate.length} plugin(s)...`)
    updateResult = await updatePluginsForConsumer({
      consumerPath,
      plugins: needsUpdate.map((d) => ({ name: d.plugin, status: d.status })),
      dryRun: DRY_RUN,
      log,
    })
  }

  // Orphan 清除（僅 --uninstall-orphans）
  let uninstallResult = { uninstalled: [], failed: [], skipped: [] }
  if (orphans.length > 0) {
    if (UNINSTALL_ORPHANS) {
      log(`Uninstalling ${orphans.length} orphan plugin(s)...`)
      uninstallResult = await uninstallOrphansForConsumer({
        consumerPath,
        orphans,
        dryRun: DRY_RUN,
        log,
      })
    } else {
      log(`ℹ ${orphans.length} 個 orphan 未清；加 --uninstall-orphans 才會清`)
    }
  }

  log('')
  log(
    `updated=${updateResult.updated.length} installed=${updateResult.installed.length} failed=${updateResult.failed.length} skipped=${updateResult.skipped.length}`,
  )
  if (updateResult.updated.length) log(`  updated:   ${updateResult.updated.join(', ')}`)
  if (updateResult.installed.length) log(`  installed: ${updateResult.installed.join(', ')}`)
  if (updateResult.failed.length) log(`  failed:    ${updateResult.failed.join(', ')}`)
  if (UNINSTALL_ORPHANS && (uninstallResult.uninstalled.length || uninstallResult.failed.length)) {
    log(
      `uninstalled=${uninstallResult.uninstalled.length} uninstall-failed=${uninstallResult.failed.length}`,
    )
    if (uninstallResult.uninstalled.length)
      log(`  uninstalled: ${uninstallResult.uninstalled.join(', ')}`)
    if (uninstallResult.failed.length) log(`  failed:      ${uninstallResult.failed.join(', ')}`)
  }
  if (
    !DRY_RUN &&
    (updateResult.updated.length ||
      updateResult.installed.length ||
      uninstallResult.uninstalled.length)
  ) {
    log('')
    log('ℹ consumer 的 Claude Code session 需重啟才會載入新版 plugin（CLI 限制）')
  }
}

async function readCentralVersion() {
  const p = join(repoRoot, '.claude-plugin', 'marketplace.json')
  const j = JSON.parse(await readFile(p, 'utf8'))
  if (!j.metadata?.version) fail('marketplace.json metadata.version 缺')
  return j.metadata.version
}

function log(m) {
  process.stdout.write(m + '\n')
}
function fail(m) {
  process.stderr.write(`[clade sync-plugins] ${m}\n`)
  process.exit(1)
}

main().catch((err) => {
  process.stderr.write(`[clade sync-plugins] ${err.stack || err.message}\n`)
  process.exit(1)
})
