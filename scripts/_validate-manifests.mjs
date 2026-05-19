#!/usr/bin/env node

/**
 * _validate-manifests.mjs — clade 自家 CI 驗證
 *
 * 檢查：
 *   - .claude-plugin/marketplace.json 結構（name / owner / metadata.version / plugins[]）
 *   - 每個 plugins[] entry 對應 plugins/<name>/.claude-plugin/plugin.json 存在
 *   - plugin.json 必填欄位：name / version / description
 *   - 所有 plugin 版本一致（整套對齊原則）
 *   - manifest.schema.json 是合法 JSONSchema
 *
 * 任一錯誤 → exit 1。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isLockedProjectionPath } from '../vendor/scripts/locked-projection.mjs'
import { listVendorTargets } from './lib/vendor-targets.mjs'

const __filename = fileURLToPath(import.meta.url)
const repoRoot = join(dirname(__filename), '..')

const errors = []

function err(msg) {
  errors.push(msg)
}

// 1. marketplace.json
const marketplacePath = join(repoRoot, '.claude-plugin', 'marketplace.json')
if (!existsSync(marketplacePath)) {
  err('.claude-plugin/marketplace.json 不存在')
  finish()
}

let marketplace
try {
  marketplace = JSON.parse(readFileSync(marketplacePath, 'utf8'))
} catch (e) {
  err(`marketplace.json 解析失敗：${e.message}`)
  finish()
}

if (!marketplace.name) err('marketplace.json 缺 name')
if (!marketplace.owner?.name) err('marketplace.json 缺 owner.name')
if (!marketplace.metadata?.version) err('marketplace.json 缺 metadata.version')
if (!Array.isArray(marketplace.plugins)) err('marketplace.json 缺 plugins[]')

const masterVersion = marketplace.metadata?.version

// 2. 每個 plugin
for (const p of marketplace.plugins || []) {
  if (!p.name) {
    err(`marketplace plugins[] 有 entry 缺 name`)
    continue
  }
  if (!p.source) err(`plugin '${p.name}' 缺 source`)

  const pluginJsonPath = join(repoRoot, 'plugins', p.name, '.claude-plugin', 'plugin.json')
  if (!existsSync(pluginJsonPath)) {
    err(`plugin '${p.name}' 對應的 plugin.json 不存在：${pluginJsonPath}`)
    continue
  }

  let pj
  try {
    pj = JSON.parse(readFileSync(pluginJsonPath, 'utf8'))
  } catch (e) {
    err(`plugin '${p.name}' plugin.json 解析失敗：${e.message}`)
    continue
  }

  if (!pj.name) err(`plugin '${p.name}' plugin.json 缺 name`)
  if (!pj.version) err(`plugin '${p.name}' plugin.json 缺 version`)
  if (!pj.description) err(`plugin '${p.name}' plugin.json 缺 description`)

  // 整套對齊（Q7 拍板）
  if (pj.version && pj.version !== masterVersion) {
    err(`plugin '${p.name}' 版本不對齊：${pj.version}（應為 ${masterVersion}）`)
  }
}

// 3. manifest.schema.json
const schemaPath = join(repoRoot, 'manifest.schema.json')
if (existsSync(schemaPath)) {
  try {
    JSON.parse(readFileSync(schemaPath, 'utf8'))
  } catch (e) {
    err(`manifest.schema.json 解析失敗：${e.message}`)
  }
}

// 4. Phase 6 (Q4 / TD-018): LOCKED_PROJECTION_RE must cover every vendor-targets
// dest path. Drift between wt-helper's regex and what propagate actually writes
// to consumers caused the false-positive blocks documented in TD-018.
//
// listVendorTargets returns absolute dest paths under a synthetic consumerRoot;
// convert to consumer-relative and check each matches LOCKED_PROJECTION_RE.
try {
  const fakeConsumerRoot = '/CONSUMER'
  // Inject a minimal manifest matching expected shape; listVendorTargets only
  // reads paths.utils which is optional, so {} is safe.
  const targets = await listVendorTargets({
    consumerRoot: fakeConsumerRoot,
    cladeRoot: repoRoot,
    manifest: { paths: {} },
  })
  const uncovered = []
  for (const t of targets) {
    if (!t?.dest) continue
    const rel = relative(fakeConsumerRoot, t.dest)
    if (!isLockedProjectionPath(rel)) {
      uncovered.push({ rel, label: t.label })
    }
  }
  if (uncovered.length > 0) {
    err(
      `LOCKED_PROJECTION_RE drift: ${uncovered.length} vendor-targets entry NOT matched by regex (TD-018 regression):`,
    )
    for (const u of uncovered.slice(0, 10)) err(`  - ${u.rel} (label: ${u.label})`)
    if (uncovered.length > 10) err(`  ... and ${uncovered.length - 10} more`)
    err(
      `  Fix: extend vendor/scripts/locked-projection.mjs LOCKED_PROJECTION_RE to cover the new paths.`,
    )
  }
} catch (e) {
  err(`LOCKED_PROJECTION_RE cross-check failed: ${e.message ?? e}`)
}

finish()

function finish() {
  if (errors.length === 0) {
    console.log(
      `✓ manifest validation passed (${marketplace?.plugins?.length || 0} plugins, version ${masterVersion})`,
    )
    process.exit(0)
  }
  console.error('✘ Manifest validation failed:')
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
