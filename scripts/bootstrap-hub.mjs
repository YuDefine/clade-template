#!/usr/bin/env node

/**
 * bootstrap-hub.mjs
 *
 * Consumer postinstall 入口。流程：
 *
 *   1. 讀 .claude/hub.json
 *   2. 確認能找到 clade repo（CLADE_HOME / ~/clade / ~/offline/clade）
 *   3. 偵測 agent runtime（claude CLI 是否在 PATH、是否有 sync-to-agents config）
 *   4. 對 Claude Code：透過 marketplace 安裝/更新 plugins（hub-core + manifest 列出的所有 hub-<group>-<variant>）
 *   5. 跑 sync-rules.mjs（散播 rules + CLAUDE.md snippet 注入）
 *   6. 跑 consumer 既有的 sync-to-agents.mjs（若 Codex 在用）
 *   7. 更新 .claude/.hub-state.json
 *
 * 模式：
 *   (default)        實際執行
 *   --dry-run        印出會做什麼但不執行
 *   --skip-plugins   跳過 plugin install（只 sync rules）
 *   --skip-codex     跳過 sync-to-agents
 */

import { execFile as execFileCb, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ensureCladeGitignore } from './lib/gitignore-governance.mjs'
import { ensureCladeNpmrc } from './lib/npmrc-governance.mjs'
import { pluginsFromManifest } from './lib/plugin-sync.mjs'
import { ensureCladeOxfmtIgnore } from './lib/oxfmtignore-governance.mjs'

const execFile = promisify(execFileCb)

const args = new Set(process.argv.slice(2))
const DRY_RUN = args.has('--dry-run')
const SKIP_PLUGINS = args.has('--skip-plugins')
const SKIP_CODEX = args.has('--skip-codex')
const VERBOSE = args.has('--verbose') || args.has('-v')

const consumerRoot = process.cwd()
const manifestPath = join(consumerRoot, '.claude', 'hub.json')
const statePath = join(consumerRoot, '.claude', '.hub-state.json')

// ─────────────────────────────────────────────────────────

async function main() {
  log('clade bootstrap')
  log(`  consumer:  ${consumerRoot}`)

  const cladeRoot = locateCladeRoot()
  log(`  clade:     ${cladeRoot}`)

  const manifest = await loadManifest()
  log(`  version:   ${manifest.version}`)
  log(`  modules:   ${formatModules(manifest.modules)}`)

  const runtime = detectRuntime()
  log(`  runtime:   ${formatRuntime(runtime)}`)

  await ensureCladeGitignore({ consumerRoot, dryRun: DRY_RUN, log })
  await ensureCladeOxfmtIgnore({ consumerRoot, dryRun: DRY_RUN, log })
  await ensureCladeNpmrc({ consumerRoot, dryRun: DRY_RUN, log })

  if (DRY_RUN) {
    log('')
    log('--dry-run, 結束')
    return
  }

  if (runtime.claudeCode && !SKIP_PLUGINS) {
    await installPlugins(cladeRoot, manifest)
  } else if (SKIP_PLUGINS) {
    log('  → 跳過 plugin install (--skip-plugins)')
  } else {
    log('  → 沒偵測到 claude CLI，跳過 plugin install')
  }

  await runSyncRules(cladeRoot)

  if (runtime.codex && !SKIP_CODEX) {
    await runSyncToAgents()
  }

  await updateState(cladeRoot, manifest, runtime)
  await checkPreCommitWired(cladeRoot)
  log('')
  log('✓ bootstrap complete')
}

/**
 * 偵測 consumer 是否已 wire pre-commit（Layer 3 防呆）。
 * 沒 wire 不擋，但印明確指引。
 */
async function checkPreCommitWired(cladeRoot) {
  const candidates = [
    join(consumerRoot, '.git', 'hooks', 'pre-commit'),
    join(consumerRoot, '.husky', 'pre-commit'),
    join(consumerRoot, 'lefthook.yml'),
    join(consumerRoot, '.lefthook.yml'),
  ]

  for (const p of candidates) {
    if (!existsSync(p)) continue
    try {
      const content = await readFile(p, 'utf8')
      if (content.includes('hub:check') || content.includes('sync-rules.mjs')) {
        return // 已 wire
      }
    } catch {
      /* ignore */
    }
  }

  // package.json 的 simple-git-hooks
  const pkgPath = join(consumerRoot, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
      const sgh = JSON.stringify(pkg['simple-git-hooks'] || {})
      if (sgh.includes('hub:check') || sgh.includes('sync-rules')) return
    } catch {
      /* ignore */
    }
  }

  log('')
  log('⚠ pre-commit 未 wire — Layer 3 防呆未生效')
  log(`  建議擇一安裝（${cladeRoot}/vendor/git-pre-commit.sh）：`)
  log(
    `    cp ${cladeRoot}/vendor/git-pre-commit.sh .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit`,
  )
  log(`  或在 .husky/pre-commit 加一行：pnpm hub:check`)
}

// ─────────────────────────────────────────────────────────
// Manifest
// ─────────────────────────────────────────────────────────

async function loadManifest() {
  if (!existsSync(manifestPath)) {
    fail(
      `manifest 不存在：.claude/hub.json\n` +
        `→ 建立 .claude/hub.json，schema 見 clade/manifest.schema.json`,
    )
  }
  const raw = await readFile(manifestPath, 'utf8')
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (err) {
    fail(`manifest 解析失敗：${err.message}`)
  }
  if (!manifest.version || !manifest.modules) {
    fail(`manifest 缺 version 或 modules`)
  }
  return manifest
}

function formatModules(modules) {
  return Object.entries(modules)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',') || '∅'}]` : v}`)
    .join(', ')
}

// ─────────────────────────────────────────────────────────
// Clade root
// ─────────────────────────────────────────────────────────

function locateCladeRoot() {
  const candidates = [
    process.env.CLADE_HOME,
    join(homedir(), 'clade'),
    join(homedir(), 'offline', 'clade'),
  ].filter(Boolean)

  for (const p of candidates) {
    const r = resolve(p)
    if (existsSync(join(r, '.claude-plugin', 'marketplace.json'))) {
      return r
    }
  }
  fail(`找不到 clade repo。設 CLADE_HOME 環境變數，或 clone 到 ~/clade / ~/offline/clade`)
}

// ─────────────────────────────────────────────────────────
// Runtime detection
// ─────────────────────────────────────────────────────────

function detectRuntime() {
  const claudeCode = hasCommand('claude')

  // Codex 偵測：consumer 已存在 sync-to-agents config 或 .agents/ 投影
  const codex =
    existsSync(join(consumerRoot, '.claude', 'sync-to-agents.config.json')) ||
    existsSync(join(consumerRoot, '.agents')) ||
    existsSync(join(consumerRoot, 'AGENTS.md'))

  return { claudeCode, codex }
}

function hasCommand(name) {
  const r = spawnSync('which', [name], { encoding: 'utf8' })
  return r.status === 0 && r.stdout.trim().length > 0
}

function formatRuntime(r) {
  const parts = []
  if (r.claudeCode) parts.push('claude-code')
  if (r.codex) parts.push('codex')
  return parts.join(' + ') || '(none detected)'
}

// ─────────────────────────────────────────────────────────
// Plugin install
// ─────────────────────────────────────────────────────────

async function installPlugins(cladeRoot, manifest) {
  const plugins = pluginsFromManifest(manifest)
  log('')
  log(`Installing ${plugins.length} plugin(s)...`)

  // 步驟 1：把 clade 加為本機 marketplace（local scope = 不入 git）
  await tryRun('claude', ['plugin', 'marketplace', 'add', cladeRoot, '--scope', 'local'], {
    label: `marketplace add ${cladeRoot}`,
    softFail: true, // 若已 add 過會 non-zero，不致命
  })

  // 步驟 2：逐個安裝（project scope = consumer repo 記錄選了哪些 plugin）
  let installed = 0
  let skipped = 0
  for (const name of plugins) {
    const pluginDir = join(cladeRoot, 'plugins', name)
    if (!existsSync(pluginDir)) {
      warn(`plugin source 缺：${name} (預計於 plugins/${name}/) — 略過`)
      skipped++
      continue
    }
    const ok = await tryRun(
      'claude',
      ['plugin', 'install', `${name}@clade`, '--scope', 'project'],
      {
        label: `install ${name}`,
        softFail: true,
      },
    )
    if (ok) installed++
    else skipped++
  }
  log(`  installed=${installed} skipped=${skipped}`)
}

async function tryRun(cmd, argv, { label, softFail = false } = {}) {
  if (VERBOSE) log(`  $ ${cmd} ${argv.join(' ')}`)
  try {
    const { stdout, stderr } = await execFile(cmd, argv)
    if (VERBOSE && stdout) log(stdout.trimEnd())
    if (VERBOSE && stderr) process.stderr.write(stderr)
    log(`  ✓ ${label}`)
    return true
  } catch (err) {
    if (softFail) {
      log(`  ⚠ ${label} (${err.code || 'failed'}; 繼續)`)
      if (VERBOSE && err.stderr) process.stderr.write(err.stderr)
      return false
    }
    fail(`${label} 失敗：${err.message}`)
  }
}

// ─────────────────────────────────────────────────────────
// sync-rules / sync-to-agents
// ─────────────────────────────────────────────────────────

async function runSyncRules(cladeRoot) {
  log('')
  log('Running sync-rules...')
  const script = join(cladeRoot, 'scripts', 'sync-rules.mjs')
  await tryRun('node', [script], { label: 'sync-rules' })
  await auditConsumerLocalRules(cladeRoot)
}

async function auditConsumerLocalRules(cladeRoot) {
  const localDir = join(consumerRoot, '.claude', 'rules', 'local')
  if (!existsSync(localDir)) return
  const { readdir } = await import('node:fs/promises')
  const entries = await readdir(localDir, { withFileTypes: true })
  const offenders = []
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue
    const file = join(localDir, e.name)
    const content = await readFile(file, 'utf8')
    const lines = content.split('\n')
    if (lines[0] !== '---') continue
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') break
      if (lines[i].startsWith('globs:')) {
        offenders.push({ name: e.name, line: i + 1 })
        break
      }
    }
  }
  if (offenders.length === 0) return
  log('')
  log('⚠ consumer local rule frontmatter audit (non-blocking):')
  for (const o of offenders) {
    log(`  - .claude/rules/local/${o.name} (line ${o.line}): uses legacy \`globs:\` key`)
  }
  log('')
  log(
    `  修：node ${cladeRoot}/scripts/codemods/rules-globs-to-paths.mjs --target .claude/rules/local --apply`,
  )
}

async function runSyncToAgents() {
  log('')
  log('Running sync-to-agents (Codex projection)...')
  const script = join(homedir(), '.claude', 'scripts', 'sync-to-agents.mjs')
  if (!existsSync(script)) {
    log('  → ~/.claude/scripts/sync-to-agents.mjs 不存在，略過')
    return
  }
  await tryRun('node', [script], { label: 'sync-to-agents', softFail: true })
}

// ─────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────

async function updateState(cladeRoot, manifest, runtime) {
  let state = {}
  if (existsSync(statePath)) {
    try {
      state = JSON.parse(await readFile(statePath, 'utf8'))
    } catch {
      /* ignore */
    }
  }
  state.cladeRoot = cladeRoot
  state.bootstrap = {
    at: new Date().toISOString(),
    version: manifest.version,
    modules: manifest.modules,
    runtime: { claudeCode: runtime.claudeCode, codex: runtime.codex },
  }
  await mkdir(join(consumerRoot, '.claude'), { recursive: true })
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

function log(msg) {
  process.stdout.write(msg + '\n')
}

function warn(msg) {
  process.stderr.write(`[clade warn] ${msg}\n`)
}

function fail(msg) {
  process.stderr.write(`[clade error] ${msg}\n`)
  process.exit(1)
}

// ─────────────────────────────────────────────────────────

main().catch((err) => {
  process.stderr.write(`[clade error] ${err.stack || err.message}\n`)
  process.exit(1)
})
