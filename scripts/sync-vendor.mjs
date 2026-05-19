#!/usr/bin/env node

/**
 * sync-vendor.mjs — 散播 clade vendor 資產到 consumer
 *
 * 處理 plugin 機制以外、必須 vendor 在 consumer 端的檔案：
 *   - scripts/audit-ux-drift.mts
 *   - scripts/review-gui.mts
 *   - scripts/spectra-advanced/* (含 lib/)
 *   - scripts/pre-commit/* (runner + checks)
 *   - scripts/pre-push/* (runner + checks)
 *   - utils/assert-never.ts → consumer 的 utils dir
 *   - vendor/actions/<name>/* → consumer 的 .github/actions/<name>/*
 *     （GitHub Composite Actions vendor 進每個 consumer，避免依賴遠端 repo）
 *
 * 不處理（plugin 接管）：
 *   - rules/* (由 sync-rules.mjs)
 *   - hooks/*.sh (由 plugin)
 *   - skills/* (由 plugin / npx skills)
 *
 * Consumer 端跑：`pnpm hub:vendor` 或 init-consumer 自動觸發。
 *
 * 模式：
 *   (default)        實際寫入
 *   --check          dry-run + drift report
 *   --force          覆寫 consumer 端可能 user-modified 的檔案（drift 時有用）
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { listVendorTargets } from './lib/vendor-targets.mjs'

const args = new Set(process.argv.slice(2))
const MODE_CHECK = args.has('--check')
const FORCE = args.has('--force')
const VERBOSE = args.has('--verbose') || args.has('-v')

const consumerRoot = process.cwd()
const cladeRoot = await locateCladeRoot()
const manifestPath = join(consumerRoot, '.claude', 'hub.json')

// ─────────────────────────────────────────────────────────

async function main() {
  const manifest = await loadManifest()
  const targets = await listVendorTargets({ consumerRoot, cladeRoot, manifest })

  const drift = []
  let synced = 0

  for (const t of targets) {
    if (!existsSync(t.src)) continue
    const status = await syncOne(t)
    if (status === 'drift') drift.push(t.label)
    else if (status === 'synced') synced++
  }

  if (MODE_CHECK) {
    if (drift.length === 0) {
      log('✓ vendor 全綠')
      process.exit(0)
    }
    log('=== Vendor drift ===')
    for (const d of drift) log(`  [drift] ${d}`)
    log('')
    log('修正：pnpm hub:vendor --force 覆寫，或 cd ~/clade 改源檔')
    process.exit(2)
  }

  log(`✓ vendor sync complete (${synced} files)`)
}

async function syncOne(t) {
  if (!existsSync(t.dest)) {
    if (MODE_CHECK) return 'drift'
    await mkdir(dirname(t.dest), { recursive: true })
    await copyFile(t.src, t.dest)
    if (t.mode) await chmod(t.dest, t.mode)
    if (VERBOSE) log(`  + ${t.label}`)
    return 'synced'
  }
  // 比對 checksum
  const [srcSha, dstSha] = await Promise.all([sha(t.src), sha(t.dest)])
  if (srcSha === dstSha) return 'unchanged'
  if (MODE_CHECK) return 'drift'
  if (!FORCE) {
    // 預設：consumer 既有檔保留（user 可能 customize）
    if (VERBOSE) log(`  ⊘ ${t.label} (consumer 端已修改，--force 才覆寫)`)
    return 'kept'
  }
  await copyFile(t.src, t.dest)
  if (t.mode) await chmod(t.dest, t.mode)
  if (VERBOSE) log(`  ↻ ${t.label} (forced)`)
  return 'synced'
}

async function loadManifest() {
  if (!existsSync(manifestPath)) {
    fail(`manifest 不存在：.claude/hub.json`)
  }
  return JSON.parse(await readFile(manifestPath, 'utf8'))
}

async function sha(path) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
    .slice(0, 16)
}

async function locateCladeRoot() {
  const candidates = [
    process.env.CLADE_HOME,
    join(homedir(), 'clade'),
    join(homedir(), 'offline', 'clade'),
  ].filter(Boolean)
  for (const p of candidates) {
    const r = resolve(p)
    if (existsSync(join(r, '.claude-plugin', 'marketplace.json'))) return r
  }
  fail(`找不到 clade repo`)
}

function log(m) {
  process.stdout.write(m + '\n')
}
function fail(m) {
  process.stderr.write(`[clade vendor] ${m}\n`)
  process.exit(1)
}

main().catch((err) => {
  process.stderr.write(`[clade vendor] ${err.stack || err.message}\n`)
  process.exit(1)
})
