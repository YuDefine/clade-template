#!/usr/bin/env node

/**
 * init-consumer.mjs — 一鍵 init 新 consumer
 *
 * 在 consumer repo 內跑（cwd = consumer root）。職責：
 *   1. 寫 .claude/hub.json (manifest)
 *   2. vendor .claude/hooks/_bootstrap-check.sh
 *   3. patch .claude/settings.json：
 *      - 加 SessionStart hook 跑 _bootstrap-check.sh
 *      - 不動 permissions / mcp / enabledPlugins
 *   4. patch package.json：
 *      - postinstall（若無）
 *      - clade-managed consumer scripts（hub:* / review:ui）
 *   5. 跑 bootstrap-hub.mjs（一次完整流程，把 plugin 都裝起來）
 *
 * 用法：
 *   cd <consumer-repo>
 *   node ~/clade/scripts/init-consumer.mjs \
 *     --auth better-auth \
 *     --db-schema supabase \
 *     --db-runtime cf-workers \
 *     --runtime cf-workers \
 *     --framework nuxt \
 *     [--domain manufacturing,finance] \
 *     [--local-hooks post-migration-gen-types.sh] \
 *     [--force]
 *
 * 模式：
 *   (default)   實際寫入；遇到既有 hub.json 沒 --force 會 fail
 *   --force     允許覆寫既有 hub.json
 *   --dry-run   印出會做的事不實際寫入
 *   --no-bootstrap  不在最後跑 bootstrap-hub
 */

import { existsSync, readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureCladeGitignore } from './lib/gitignore-governance.mjs'
import { ensureCladeOxfmtIgnore } from './lib/oxfmtignore-governance.mjs'
import { HUB_SCRIPTS } from './lib/hub-scripts.mjs'

const __filename = fileURLToPath(import.meta.url)
const cladeRoot = resolve(dirname(__filename), '..')
const consumerRoot = process.cwd()

// ─────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────

const argv = process.argv.slice(2)

function getOpt(name) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

const FORCE = argv.includes('--force')
const DRY_RUN = argv.includes('--dry-run')
const NO_BOOTSTRAP = argv.includes('--no-bootstrap')
const VERSION = getOpt('version') || readCladeVersion()

const manifest = {
  version: VERSION,
  modules: {
    auth: getOpt('auth'),
    'db-schema': getOpt('db-schema'),
    'db-runtime': getOpt('db-runtime'),
    runtime: getOpt('runtime'),
    framework: getOpt('framework'),
    domain: parseList(getOpt('domain')),
  },
  localHooks: parseList(getOpt('local-hooks')),
}

function parseList(s) {
  if (!s) return []
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

function readCladeVersion() {
  const p = join(cladeRoot, '.claude-plugin', 'marketplace.json')
  return JSON.parse(readFileSync(p, 'utf8')).metadata.version
}

// ─────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────

function validateManifest() {
  const required = ['auth', 'db-schema', 'db-runtime', 'runtime', 'framework']
  const missing = required.filter((k) => !manifest.modules[k])
  if (missing.length) {
    fail(
      `缺 module 設定：${missing.map((k) => `--${k}`).join(' ')}\n` +
        `  schema 列舉值見 ${cladeRoot}/manifest.schema.json`,
    )
  }
}

// ─────────────────────────────────────────────────────────
// Steps
// ─────────────────────────────────────────────────────────

async function writeHubJson() {
  const dest = join(consumerRoot, '.claude', 'hub.json')
  if (existsSync(dest) && !FORCE) {
    fail(`.claude/hub.json 已存在；加 --force 覆寫`)
  }
  log(`▸ 寫 .claude/hub.json`)
  if (DRY_RUN) return
  await mkdir(join(consumerRoot, '.claude'), { recursive: true })
  await writeFile(dest, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
}

async function vendorBootstrapCheck() {
  const src = join(cladeRoot, 'vendor', '_bootstrap-check.sh')
  const dest = join(consumerRoot, '.claude', 'hooks', '_bootstrap-check.sh')
  log(`▸ vendor .claude/hooks/_bootstrap-check.sh`)
  if (DRY_RUN) return
  await mkdir(dirname(dest), { recursive: true })
  await copyFile(src, dest)
  await chmod(dest, 0o755)
}

/**
 * Layer 3：安裝 git pre-commit drift gate。
 *
 * 偵測順序：
 *   1. 不是 git repo → 略過
 *   2. 偵測到 husky / lefthook / simple-git-hooks → 不自動裝（外部工具管理），印明確指引
 *   3. .git/hooks/pre-commit 不存在 → 自動 cp + chmod 755
 *   4. .git/hooks/pre-commit 存在且含 CLADE marker → refresh（更新到最新）
 *   5. .git/hooks/pre-commit 存在但非 clade 寫的 → 不覆寫，印手動加裝指引
 */
async function installPreCommitHook() {
  const gitDir = join(consumerRoot, '.git')
  if (!existsSync(gitDir)) {
    log(`▸ pre-commit: 不是 git repo，略過`)
    return
  }

  // 偵測外部 hook 管理工具
  const externalSignals = [
    { path: join(consumerRoot, '.husky', 'pre-commit'), name: 'husky' },
    { path: join(consumerRoot, 'lefthook.yml'), name: 'lefthook' },
    { path: join(consumerRoot, '.lefthook.yml'), name: 'lefthook' },
  ]
  let externalManager = null
  for (const sig of externalSignals) {
    if (existsSync(sig.path)) {
      externalManager = sig.name
      break
    }
  }
  if (!externalManager) {
    const pkgPath = join(consumerRoot, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        if (pkg['simple-git-hooks']) externalManager = 'simple-git-hooks'
      } catch {
        /* ignore */
      }
    }
  }
  if (externalManager === 'husky') {
    await wireHuskyDriftGate()
    return
  }
  if (externalManager) {
    log(`▸ pre-commit: 偵測到 ${externalManager} — 不自動修改 ${externalManager} config`)
    log(`  請手動在 ${externalManager} config 加一行：pnpm hub:check`)
    return
  }

  const vendorSrc = join(cladeRoot, 'vendor', 'git-pre-commit.sh')
  if (!existsSync(vendorSrc)) {
    log(`  ⚠ 找不到 ${vendorSrc} — 略過 pre-commit 安裝`)
    return
  }

  const gitHooksDir = join(gitDir, 'hooks')
  await mkdir(gitHooksDir, { recursive: true }).catch(() => {})
  const preCommitPath = join(gitHooksDir, 'pre-commit')
  const cladeMarker = '# CLADE:PRE-COMMIT-HOOK'

  if (!existsSync(preCommitPath)) {
    log(`▸ install .git/hooks/pre-commit (clade drift gate)`)
    if (DRY_RUN) return
    await copyFile(vendorSrc, preCommitPath)
    await chmod(preCommitPath, 0o755)
    return
  }

  const existing = await readFile(preCommitPath, 'utf8')
  if (existing.includes(cladeMarker)) {
    log(`▸ refresh .git/hooks/pre-commit (clade drift gate)`)
    if (DRY_RUN) return
    await copyFile(vendorSrc, preCommitPath)
    await chmod(preCommitPath, 0o755)
    return
  }

  log(`▸ pre-commit: .git/hooks/pre-commit 已存在且非 clade 管理 — 不覆寫`)
  log(`  若要啟用 drift gate，手動加一行（在 set -e 後）：`)
  log(`    bash "${vendorSrc}" || exit 1`)
}

/**
 * 偵測到 husky 時，把 drift gate wire 進 .husky/pre-commit。
 * - 已含 hub:check / sync-rules.mjs → 不動
 * - 否則在 shebang 後插入帶 CLADE-DRIFT-GATE marker 的命令，未來能精確偵測 + 重 wire
 */
async function wireHuskyDriftGate() {
  const huskyHook = join(consumerRoot, '.husky', 'pre-commit')
  const content = await readFile(huskyHook, 'utf8')
  if (content.includes('hub:check') || content.includes('sync-rules.mjs')) {
    log(`▸ pre-commit: husky 已 wire drift gate — 跳過`)
    return
  }
  log(`▸ pre-commit: wire drift gate 進 .husky/pre-commit`)
  if (DRY_RUN) return
  const lines = content.split('\n')
  const insertAt = lines[0].startsWith('#!') ? 1 : 0
  const inject = [
    '',
    '# CLADE-DRIFT-GATE — auto-wired by clade init-consumer',
    '# 阻擋有 LOCKED 檔 drift 的 commit。修復方式：pnpm hub:sync',
    'node "${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-rules.mjs" --check || exit 1',
    '',
  ]
  lines.splice(insertAt, 0, ...inject)
  await writeFile(huskyHook, lines.join('\n'), 'utf8')
}

async function patchSettings() {
  const dest = join(consumerRoot, '.claude', 'settings.json')
  log(`▸ patch .claude/settings.json (清 stale hooks + 加 SessionStart hook)`)
  let s = {}
  if (existsSync(dest)) {
    try {
      s = JSON.parse(await readFile(dest, 'utf8'))
    } catch {
      /* fall through */
    }
  }

  // 步驟 1：清掉指向白名單外 .sh 的 hook entry
  // 白名單 = _bootstrap-check.sh + manifest.localHooks
  // 不是 .sh 結尾的 command（例如 node ... .mjs）一律保留
  if (s.hooks) {
    const allow = new Set(['_bootstrap-check.sh', ...(manifest.localHooks || [])])
    const cleaned = cleanStaleHooks(s.hooks, allow)
    const removed = countHooks(s.hooks) - countHooks(cleaned)
    if (removed > 0) {
      log(`  cleaned ${removed} stale hook entries`)
    }
    s.hooks = cleaned
  }

  // 步驟 2：加 SessionStart wire（若未 wire）
  s.hooks = s.hooks || {}
  s.hooks.SessionStart = s.hooks.SessionStart || []
  const wired = s.hooks.SessionStart.some((group) =>
    (group.hooks || []).some((h) => (h.command || '').includes('_bootstrap-check.sh')),
  )
  if (!wired) {
    s.hooks.SessionStart.push({
      hooks: [
        {
          type: 'command',
          command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/_bootstrap-check.sh',
          timeout: 30,
        },
      ],
    })
  }

  if (DRY_RUN) return
  await writeFile(dest, JSON.stringify(s, null, 2) + '\n', 'utf8')
}

/**
 * 過濾 hooks 區塊：
 *   - 移除指向白名單外 .sh 檔案的 entry
 *   - 保留 non-.sh command（node ... .mjs 之類）
 *   - 自動清空陣列 / 空 group
 */
function cleanStaleHooks(hooksConfig, allowSet) {
  const result = {}
  for (const [event, groups] of Object.entries(hooksConfig)) {
    if (!Array.isArray(groups)) continue
    const cleanGroups = []
    for (const g of groups) {
      const cleanHooks = (g.hooks || []).filter((h) => !isStaleShRef(h.command || '', allowSet))
      if (cleanHooks.length > 0) {
        cleanGroups.push({ ...g, hooks: cleanHooks })
      }
    }
    if (cleanGroups.length > 0) {
      result[event] = cleanGroups
    }
  }
  return result
}

function isStaleShRef(command, allowSet) {
  // 抓 command 內任何 .sh 路徑的最後一段檔名
  const match = command.match(/\/([\w._-]+\.sh)\b/)
  if (!match) return false // 不是 .sh 引用
  return !allowSet.has(match[1])
}

function countHooks(hooksConfig) {
  let n = 0
  for (const groups of Object.values(hooksConfig || {})) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) n += (g.hooks || []).length
  }
  return n
}

async function patchPackageJson() {
  const dest = join(consumerRoot, 'package.json')
  log(`▸ patch package.json (加 postinstall + clade-managed scripts)`)
  if (!existsSync(dest)) {
    log(`  ⊘ 沒 package.json — 略過`)
    return
  }
  const pkg = JSON.parse(await readFile(dest, 'utf8'))
  pkg.scripts = pkg.scripts || {}

  const POSTINSTALL = `node -e "const f=require('node:fs'),p=require('node:path'),o=require('node:os'),s=require('node:child_process');const c=process.env.CLADE_HOME||[p.join(o.homedir(),'clade'),p.join(o.homedir(),'offline','clade')].find(x=>f.existsSync(x));if(!c){console.warn('[clade] not found locally — skip bootstrap. Set CLADE_HOME or clone to ~/clade');process.exit(0)}const r=s.spawnSync('node',[p.join(c,'scripts','bootstrap-hub.mjs')],{stdio:'inherit'});process.exit(r.status||0)"`

  let added = 0
  for (const [k, v] of Object.entries(HUB_SCRIPTS)) {
    if (!pkg.scripts[k]) {
      pkg.scripts[k] = v
      added++
    }
  }
  if (!pkg.scripts.postinstall) {
    pkg.scripts.postinstall = POSTINSTALL
    added++
  } else if (!pkg.scripts.postinstall.includes('bootstrap-hub.mjs')) {
    log(`  ⚠ postinstall 已存在但不含 clade bootstrap — 請手動合併：`)
    log(`    ${POSTINSTALL}`)
  }
  log(`  added=${added}`)
  if (DRY_RUN) return
  await writeFile(dest, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
}

function runBootstrap() {
  log(`▸ run bootstrap-hub.mjs`)
  if (DRY_RUN) return
  const r = spawnSync('node', [join(cladeRoot, 'scripts', 'bootstrap-hub.mjs')], {
    cwd: consumerRoot,
    stdio: 'inherit',
    env: { ...process.env, CLADE_HOME: cladeRoot },
  })
  if (r.status !== 0) {
    fail(`bootstrap-hub 失敗 (exit ${r.status})`)
  }
}

function runVendorSync() {
  log(`▸ run sync-vendor.mjs (audit-ux-drift / review-gui / spectra-advanced runtime / utils)`)
  if (DRY_RUN) return
  const r = spawnSync('node', [join(cladeRoot, 'scripts', 'sync-vendor.mjs')], {
    cwd: consumerRoot,
    stdio: 'inherit',
    env: { ...process.env, CLADE_HOME: cladeRoot },
  })
  // sync-vendor 不致命（既有檔保留，drift 警告即可）
  if (r.status !== 0 && r.status !== 2) {
    log(`  ⚠ sync-vendor exit ${r.status}（繼續）`)
  }
}

// ─────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────

async function main() {
  log(`clade init-consumer`)
  log(`  consumer:  ${consumerRoot}`)
  log(`  clade:     ${cladeRoot}`)
  log(`  manifest:  ${JSON.stringify(manifest)}`)
  log('')

  validateManifest()

  if (DRY_RUN) log('(dry-run; 不實際寫入)')
  log('')

  await writeHubJson()
  await vendorBootstrapCheck()
  await patchSettings()
  await patchPackageJson()
  await ensureCladeGitignore({ consumerRoot, dryRun: DRY_RUN, log })
  await ensureCladeOxfmtIgnore({ consumerRoot, dryRun: DRY_RUN, log })
  await installPreCommitHook()
  if (!NO_BOOTSTRAP) {
    log('')
    runBootstrap()
    runVendorSync()
  }

  log('')
  log('✓ consumer 初始化完成')
  log('')
  log('下一步建議：')
  log('  1. 把 consumer 加進 ~/clade/consumers.local（給 propagate.mjs 用）')
  log('  2. 安裝 Layer 4 CI：')
  log(
    `     mkdir -p .github/workflows && cp ${cladeRoot}/vendor/clade-check.yml .github/workflows/`,
  )
}

function log(m) {
  process.stdout.write(m + '\n')
}
function fail(m) {
  process.stderr.write(`[clade init] ${m}\n`)
  process.exit(1)
}

main().catch((err) => {
  process.stderr.write(`[clade init] ${err.stack || err.message}\n`)
  process.exit(1)
})
