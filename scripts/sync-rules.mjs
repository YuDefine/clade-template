#!/usr/bin/env node

/**
 * sync-rules.mjs
 *
 * 由 consumer repo 內呼叫（postinstall / hub:check / hub:doctor 都會用到）。
 *
 * 職責：
 *   1. 讀 consumer 的 .claude/hub.json (manifest)
 *   2. 從 clade repo 拉 rules/core/* + rules/modules/<group>/<variant>/*
 *   3. 寫入 consumer 的 .claude/rules/ + 加 banner + chmod 444
 *   4. 注入 CLAUDE.md 的 marker 段落（從 claude-md/core-snippets/）
 *   5. 從 plugins/<selected>/scripts/* 散播 consumer runtime scripts
 *   6. 從 plugins/hub-core/skills/spectra* 散播 spectra-* SKILL（banner + chmod 444）
 *   7. 從 plugins/<selected>/commands/* 散播 plugin slash commands
 *      （banner + chmod 444；orphan 偵測為 banner-aware，不誤刪 consumer 自家 commands）
 *   8. 維護 .claude/.hub-state.json — 記每個檔案的 checksum
 *   9. 驗證 cross-module reference marker
 *
 * 模式：
 *   (default)        實際寫入
 *   --check          dry-run + drift report；drift 存在 → exit 2
 *   --prune          清除 orphan（rules/ 全部、hooks/ 非白名單、commands/ 帶 LOCKED banner 但 source 已移除）
 *
 * 找 clade repo 的順序：
 *   1. env CLADE_HOME
 *   2. ~/clade
 *   3. ~/offline/clade
 *   4. 報錯
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { ensureCladeOxfmtIgnore } from './lib/oxfmtignore-governance.mjs'

// ─────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────

const args = new Set(process.argv.slice(2))
const MODE_CHECK = args.has('--check')
const MODE_PRUNE = args.has('--prune')
const VERBOSE = args.has('--verbose') || args.has('-v')

const consumerRoot = process.cwd()
const cladeRoot = await locateCladeRoot()
const manifestPath = join(consumerRoot, '.claude', 'hub.json')
const stateDir = join(consumerRoot, '.claude')
const statePath = join(stateDir, '.hub-state.json')
const rulesOutDir = join(consumerRoot, '.claude', 'rules')
const scriptsOutDir = join(consumerRoot, '.claude', 'scripts')
const skillsOutDir = join(consumerRoot, '.claude', 'skills')
const commandsOutDir = join(consumerRoot, '.claude', 'commands')
const hooksOutDir = join(consumerRoot, '.claude', 'hooks')
const agentsOutDir = join(consumerRoot, '.claude', 'agents')
const claudeMdPath = join(consumerRoot, 'CLAUDE.md')

// `_bootstrap-check.sh` 永遠白名單；其他自家 hook 由 manifest.localHooks 宣告
const ALWAYS_LOCAL_HOOKS = new Set(['_bootstrap-check.sh'])

const driftReports = []
const orphanReports = []
const warningReports = []

const RULE_LINE_WARN_THRESHOLD = 200

let existingChecksums = null
const skipStats = { rules: 0, scripts: 0, skills: 0, commands: 0, agents: 0 }

async function loadExistingChecksums() {
  if (!existsSync(statePath)) return null
  try {
    const j = JSON.parse(await readFile(statePath, 'utf8'))
    if (j.cladeRoot && j.cladeRoot !== cladeRoot) return null
    return j.checksums || null
  } catch {
    return null
  }
}

function shouldSkipWrite(key, expectedHash, dest) {
  if (!existingChecksums) return false
  if (existingChecksums[key] !== expectedHash) return false
  if (!existsSync(dest)) return false
  return true
}

// ─────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────

async function main() {
  const manifest = await loadManifest()
  existingChecksums = await loadExistingChecksums()
  const ruleSources = await collectRuleSources(manifest)
  const snippetSources = await collectSnippetSources()
  const pluginScriptSources = await collectPluginScriptSources(manifest)
  const pluginSkillSources = await collectPluginSkillSources()
  const pluginCommandSources = await collectPluginCommandSources(manifest)
  const pluginAgentSources = await collectPluginAgentSources(manifest)

  if (MODE_CHECK) {
    await checkRules(ruleSources)
    await checkSnippets(snippetSources)
    await checkPluginScripts(pluginScriptSources)
    await checkPluginSkills(pluginSkillSources)
    await checkPluginCommands(pluginCommandSources)
    await checkPluginAgents(pluginAgentSources)
    await checkOrphans(ruleSources)
    await checkHookOrphans(manifest)
    await checkCommandOrphans(pluginCommandSources)
    await checkAgentOrphans(pluginAgentSources)
    await checkLegacyPrettierIgnore()
    await checkRuleFrontmatterHygiene(ruleSources)
    await reportDrift()
  } else if (MODE_PRUNE) {
    await syncRules(ruleSources)
    await syncPromotionEntries(ruleSources)
    await syncSnippets(snippetSources)
    await syncPluginScripts(pluginScriptSources)
    await syncPluginSkills(pluginSkillSources)
    await syncPluginCommands(pluginCommandSources)
    await syncPluginAgents(pluginAgentSources)
    await ensureCladeOxfmtIgnore({ consumerRoot, log: VERBOSE ? log : () => {} })
    await pruneOrphans(ruleSources)
    await pruneHookOrphans(manifest)
    await pruneCommandOrphans(pluginCommandSources)
    await pruneAgentOrphans(pluginAgentSources)
    await writeState(
      ruleSources,
      pluginScriptSources,
      pluginSkillSources,
      pluginCommandSources,
      pluginAgentSources,
    )
  } else {
    await syncRules(ruleSources)
    await syncPromotionEntries(ruleSources)
    await syncSnippets(snippetSources)
    await syncPluginScripts(pluginScriptSources)
    await syncPluginSkills(pluginSkillSources)
    await syncPluginCommands(pluginCommandSources)
    await syncPluginAgents(pluginAgentSources)
    await ensureCladeOxfmtIgnore({ consumerRoot, log: VERBOSE ? log : () => {} })
    await writeState(
      ruleSources,
      pluginScriptSources,
      pluginSkillSources,
      pluginCommandSources,
      pluginAgentSources,
    )
  }

  const totalSkipped =
    skipStats.rules + skipStats.scripts + skipStats.skills + skipStats.commands + skipStats.agents
  const skipNote = totalSkipped > 0 ? ` — ${totalSkipped} skipped (unchanged)` : ''
  log(
    `✓ clade sync complete (${ruleSources.length} rules, ${snippetSources.length} snippets, ${pluginScriptSources.length} scripts, ${pluginSkillSources.length} skill files, ${pluginCommandSources.length} commands, ${pluginAgentSources.length} agents)${skipNote}`,
  )
}

// ─────────────────────────────────────────────────────────
// Manifest
// ─────────────────────────────────────────────────────────

async function loadManifest() {
  if (!existsSync(manifestPath)) {
    fail(
      `manifest 不存在：${rel(manifestPath)}\n` +
        `→ 建立 .claude/hub.json，參考 ${cladeRoot}/manifest.schema.json`,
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

// ─────────────────────────────────────────────────────────
// Rule sources
// ─────────────────────────────────────────────────────────

/**
 * 列出本次 sync 該散播的所有 rule 檔（絕對路徑 + 目標檔名）。
 * 來源：rules/core/* + rules/modules/<group>/<variant>/*
 */
async function collectRuleSources(manifest) {
  const sources = []

  // core/
  const coreDir = join(cladeRoot, 'rules', 'core')
  if (existsSync(coreDir)) {
    for (const f of await listMd(coreDir)) {
      sources.push({ src: join(coreDir, f), name: f, origin: 'core' })
    }
  }

  // modules/
  for (const [group, value] of Object.entries(manifest.modules)) {
    const variants = Array.isArray(value) ? value : [value]
    for (const variant of variants) {
      if (!variant) continue
      const variantDir = join(cladeRoot, 'rules', 'modules', group, variant)
      if (!existsSync(variantDir)) continue
      for (const f of await listMd(variantDir)) {
        sources.push({
          src: join(variantDir, f),
          name: f,
          origin: `${group}/${variant}`,
        })
      }
    }
  }

  // 衝突檢查：同名檔案來自多 origin → 報錯
  const seen = new Map()
  for (const s of sources) {
    if (seen.has(s.name)) {
      fail(`規則檔名衝突：${s.name} 同時來自 [${seen.get(s.name)}] 與 [${s.origin}]`)
    }
    seen.set(s.name, s.origin)
  }

  // 驗證 cross-module reference marker
  await validateRequiresMarkers(sources, manifest)

  return sources
}

async function listMd(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'README.md')
    .map((e) => e.name)
}

/**
 * Marker 格式：<!-- requires-module: <group>/<variant> -->
 * 規則：marker 必須對應 consumer manifest 真的有選的 module，否則 warn。
 */
async function validateRequiresMarkers(sources, manifest) {
  const re = /<!--\s*requires-module:\s*([\w-]+)\/([\w-]+)\s*-->/g
  for (const s of sources) {
    const content = await readFile(s.src, 'utf8')
    for (const m of content.matchAll(re)) {
      const [, group, variant] = m
      const mfValue = manifest.modules[group]
      const selected = Array.isArray(mfValue) ? mfValue : [mfValue]
      if (!selected.includes(variant)) {
        warn(`${s.name}: 引用 ${group}/${variant}，但 manifest 未選 — 段落可能與此 consumer 無關`)
      }
    }
  }
}

// ─────────────────────────────────────────────────────────
// Snippet sources（CLAUDE.md 注入）
// ─────────────────────────────────────────────────────────

async function collectSnippetSources() {
  const dir = join(cladeRoot, 'claude-md', 'core-snippets')
  if (!existsSync(dir)) return []
  const sources = []
  for (const f of await listMd(dir)) {
    sources.push({
      src: join(dir, f),
      name: f.replace(/\.md$/, ''), // 'language.md' → 'language'
    })
  }
  return sources
}

// ─────────────────────────────────────────────────────────
// Plugin script sources
// ─────────────────────────────────────────────────────────

async function collectPluginScriptSources(manifest) {
  const sources = []
  for (const plugin of pluginsFromManifest(manifest)) {
    const dir = join(cladeRoot, 'plugins', plugin, 'scripts')
    if (!existsSync(dir)) continue
    for (const relPath of await listFilesRecursive(dir)) {
      sources.push({
        src: join(dir, relPath),
        name: relPath,
        origin: plugin,
      })
    }
  }

  const seen = new Map()
  const uniqueSources = []
  for (const s of sources) {
    const current = { origin: s.origin, hash: await sha(s.src) }
    const previous = seen.get(s.name)
    if (previous) {
      if (previous.hash !== current.hash) {
        fail(`script 檔名衝突：${s.name} 同時來自 [${previous.origin}] 與 [${s.origin}]`)
      }
      continue
    }
    seen.set(s.name, current)
    uniqueSources.push(s)
  }

  return uniqueSources
}

function pluginsFromManifest(manifest) {
  const list = ['hub-core']
  const seen = new Set(list)
  for (const [group, value] of Object.entries(manifest.modules)) {
    const variants = Array.isArray(value) ? value : [value]
    for (const variant of variants) {
      const plugin = variant ? `hub-${group}-${variant}` : null
      if (plugin && !seen.has(plugin)) {
        seen.add(plugin)
        list.push(plugin)
      }
    }
  }
  return list
}

// ─────────────────────────────────────────────────────────
// Plugin skill sources (spectra-* only — a1 白名單)
// ─────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────
// Plugin command sources
// ─────────────────────────────────────────────────────────
//
// 散播規則：每個 enabled plugin 的 commands/* (.md) 都會 sync 到 consumer
// 的 .claude/commands/。檔名衝突（同名 command 來自多個 plugin）會 fail。
// Consumer 自家 commands（不在任何 plugin 裡的，例如 deploy-related 的
// freeze.md / canary.md / ship.md 之類業務 command）保留原狀，**不**會被
// orphan check 掃出來——commands/ 不像 rules/ 是中央倉完全擁有，consumer
// 可以自己加 local commands。
//
// 同步行為：
//   - chmod 444（LOCKED）— consumer 不能直接改，要改回 clade 改源
//   - 注入 LOCKED banner（YAML frontmatter-aware）

async function collectPluginCommandSources(manifest) {
  const sources = []
  for (const plugin of pluginsFromManifest(manifest)) {
    const dir = join(cladeRoot, 'plugins', plugin, 'commands')
    if (!existsSync(dir)) continue
    for (const relPath of await listFilesRecursive(dir)) {
      if (!relPath.endsWith('.md')) continue
      sources.push({
        src: join(dir, relPath),
        name: relPath,
        origin: plugin,
      })
    }
  }

  const seen = new Map()
  for (const s of sources) {
    if (seen.has(s.name)) {
      fail(`command 檔名衝突：${s.name} 同時來自 [${seen.get(s.name)}] 與 [${s.origin}]`)
    }
    seen.set(s.name, s.origin)
  }

  return sources
}

// ─────────────────────────────────────────────────────────
// Plugin agent sources
// ─────────────────────────────────────────────────────────
//
// 散播規則：每個 enabled plugin 的 agents/**/*.md（含 references/ 子目錄）都會
// sync 到 consumer 的 .claude/agents/。檔名衝突（同名 agent 來自多個 plugin）
// 會 fail。Consumer 自家 agents（沒有 LOCKED banner）保留原狀，**不**會被
// orphan check 掃出來（與 commands 同策略）。
//
// 同步行為：
//   - chmod 444（LOCKED）— consumer 不能直接改，要回 clade 改源
//   - 注入 LOCKED banner（YAML frontmatter-aware）
//   - 保留 references/ 子目錄結構

async function collectPluginAgentSources(manifest) {
  const sources = []
  for (const plugin of pluginsFromManifest(manifest)) {
    const dir = join(cladeRoot, 'plugins', plugin, 'agents')
    if (!existsSync(dir)) continue
    for (const relPath of await listFilesRecursive(dir)) {
      if (!relPath.endsWith('.md')) continue
      sources.push({
        src: join(dir, relPath),
        name: relPath,
        origin: plugin,
      })
    }
  }

  const seen = new Map()
  for (const s of sources) {
    if (seen.has(s.name)) {
      fail(`agent 檔名衝突：${s.name} 同時來自 [${seen.get(s.name)}] 與 [${s.origin}]`)
    }
    seen.set(s.name, s.origin)
  }

  return sources
}

async function collectPluginSkillSources() {
  const sources = []
  const skillsDir = join(cladeRoot, 'plugins', 'hub-core', 'skills')
  if (!existsSync(skillsDir)) return sources

  const entries = await readdir(skillsDir, { withFileTypes: true })
  const skillDirs = entries
    .filter((e) => e.isDirectory() && (e.name === 'spectra' || e.name.startsWith('spectra-')))
    .map((e) => e.name)
    .toSorted()

  for (const skill of skillDirs) {
    const dir = join(skillsDir, skill)
    for (const relPath of await listFilesRecursive(dir)) {
      sources.push({
        src: join(dir, relPath),
        name: join(skill, relPath),
        skill,
      })
    }
  }
  return sources
}

async function listFilesRecursive(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const relPath = prefix ? join(prefix, entry.name) : entry.name
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(fullPath, relPath)))
    } else if (entry.isFile()) {
      files.push(relPath)
    }
  }
  return files
}

// ─────────────────────────────────────────────────────────
// Sync (write)
// ─────────────────────────────────────────────────────────

/**
 * Rule files 也常有 YAML frontmatter（description / paths）；banner 必須注入到
 * frontmatter 結束之後，否則 Claude Code 的 frontmatter parser（只認第一行就是
 * `---`）會看不到 frontmatter，整檔變成 unconditional always-load，path-scoped
 * 機制完全失效。
 */
function injectRuleBanner(body, origin, name) {
  const banner = makeBanner(origin, name)
  if (body.startsWith('---\n')) {
    const fmEndIdx = body.indexOf('\n---\n', 4)
    if (fmEndIdx > 0) {
      const splitAt = fmEndIdx + 5
      return body.slice(0, splitAt) + banner + body.slice(splitAt)
    }
  }
  return banner + body
}

async function syncRules(sources) {
  await mkdir(rulesOutDir, { recursive: true })
  for (const s of sources) {
    const dest = join(rulesOutDir, s.name)
    const body = await readFile(s.src, 'utf8')
    const final = injectRuleBanner(body, s.origin, s.name)
    const expectedHash = sha256(final)
    if (shouldSkipWrite(`rules/${s.name}`, expectedHash, dest)) {
      skipStats.rules++
      if (VERBOSE) log(`  rules/  ${s.name}  (skip — unchanged)`)
      continue
    }
    if (existsSync(dest)) {
      await chmod(dest, 0o644).catch(() => {})
    }
    await writeFile(dest, final, 'utf8')
    await chmod(dest, 0o444)
    if (VERBOSE) log(`  rules/  ${s.name}  ← ${s.origin}`)
  }
}

// 對含 hard rules（**MUST** / **NEVER**）的 rule 檔，自動補
// `.claude/sync-to-agents.config.json` 的 source-pointer entry，避免 propagate
// 過程中 sync-to-agents 因「高風險 rule 尚未分類」而 fail。已存在 entry 不覆寫。
async function syncPromotionEntries(sources) {
  const cfgPath = join(consumerRoot, '.claude', 'sync-to-agents.config.json')
  if (!existsSync(cfgPath)) return // consumer 還沒初始化過 sync-to-agents

  let cfg
  try {
    cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
  } catch (err) {
    log(`  ⚠ 解析 ${rel(cfgPath)} 失敗：${err.message}（skip promotion auto-fill）`)
    return
  }

  if (!cfg.promotionRules || typeof cfg.promotionRules !== 'object') {
    cfg.promotionRules = {}
  }

  const HARD_RULE_RE = /(?:\*\*(?:MUST|NEVER)\*\*|\bMUST\b|\bNEVER\b)/
  const added = []
  for (const s of sources) {
    if (cfg.promotionRules[s.name]) continue
    const body = await readFile(s.src, 'utf8')
    if (!body.split('\n').some((line) => HARD_RULE_RE.test(line))) continue
    cfg.promotionRules[s.name] = {
      mode: 'source-pointer',
      summary:
        'Keep the canonical rule in .claude/rules and expose only the source entry point in CLAUDE.md',
      verify: [],
    }
    added.push(s.name)
  }

  if (added.length === 0) return
  await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  log(`  ✓ promotion auto-fill: ${added.length} 條 → ${rel(cfgPath)}`)
  if (VERBOSE) {
    for (const name of added) log(`    + ${name} → source-pointer`)
  }
}

async function syncSnippets(sources) {
  if (sources.length === 0) return
  let claudeMd = existsSync(claudeMdPath) ? await readFile(claudeMdPath, 'utf8') : `# CLAUDE.md\n`

  for (const s of sources) {
    const body = await readFile(s.src, 'utf8')
    claudeMd = injectMarkerBlock(claudeMd, s.name, body)
  }

  // CLAUDE.md 不 chmod 444（consumer 在 marker 外要能寫）
  await writeFile(claudeMdPath, claudeMd, 'utf8')
  if (VERBOSE) log(`  CLAUDE.md  ${sources.length} snippets injected`)
}

async function syncPluginScripts(sources) {
  if (sources.length === 0) return
  await mkdir(scriptsOutDir, { recursive: true })
  for (const s of sources) {
    const dest = join(scriptsOutDir, s.name)
    await mkdir(dirname(dest), { recursive: true })
    const expectedHash = await sha(s.src)
    if (shouldSkipWrite(`scripts/${s.name}`, expectedHash, dest)) {
      skipStats.scripts++
      if (VERBOSE) log(`  scripts/  ${s.name}  (skip — unchanged)`)
      continue
    }
    if (existsSync(dest)) {
      await chmod(dest, 0o644).catch(() => {})
    }
    await copyFile(s.src, dest)
    const sourceMode = (await stat(s.src)).mode
    await chmod(dest, sourceMode & 0o111 ? 0o755 : 0o644)
    if (VERBOSE) log(`  scripts/  ${s.name}  ← ${s.origin}`)
  }
}

async function syncPluginSkills(sources) {
  if (sources.length === 0) return
  await mkdir(skillsOutDir, { recursive: true })
  for (const s of sources) {
    const dest = join(skillsOutDir, s.name)
    await mkdir(dirname(dest), { recursive: true })
    const body = await readFile(s.src, 'utf8')
    const final = isSkillEntry(s.name) ? injectSkillBanner(body, s.skill) : body
    const expectedHash = sha256(final)
    if (shouldSkipWrite(`skills/${s.name}`, expectedHash, dest)) {
      skipStats.skills++
      if (VERBOSE) log(`  skills/  ${s.name}  (skip — unchanged)`)
      continue
    }
    if (existsSync(dest)) {
      await chmod(dest, 0o644).catch(() => {})
    }
    await writeFile(dest, final, 'utf8')
    await chmod(dest, 0o444)
    if (VERBOSE) log(`  skills/  ${s.name}  ← hub-core`)
  }
}

async function syncPluginCommands(sources) {
  if (sources.length === 0) return
  await mkdir(commandsOutDir, { recursive: true })
  for (const s of sources) {
    const dest = join(commandsOutDir, s.name)
    await mkdir(dirname(dest), { recursive: true })
    const body = await readFile(s.src, 'utf8')
    const final = injectCommandBanner(body, s.origin, s.name)
    const expectedHash = sha256(final)
    if (shouldSkipWrite(`commands/${s.name}`, expectedHash, dest)) {
      skipStats.commands++
      if (VERBOSE) log(`  commands/  ${s.name}  (skip — unchanged)`)
      continue
    }
    if (existsSync(dest)) {
      await chmod(dest, 0o644).catch(() => {})
    }
    await writeFile(dest, final, 'utf8')
    await chmod(dest, 0o444)
    if (VERBOSE) log(`  commands/  ${s.name}  ← ${s.origin}`)
  }
}

function makeCommandBanner(origin, name) {
  return [
    `<!--`,
    `🔒 LOCKED — managed by clade`,
    `Source: plugins/${origin}/commands/${name}`,
    `Edit at: ${cladeRoot}`,
    `Local edits will be reverted by the next sync.`,
    `-->`,
    ``,
    ``,
  ].join('\n')
}

/**
 * Command files 也常有 YAML frontmatter（description）；banner 必須注入到
 * frontmatter 結束之後，否則破壞 YAML parsing。
 */
function injectCommandBanner(body, origin, name) {
  const banner = makeCommandBanner(origin, name)
  if (body.startsWith('---\n')) {
    const fmEndIdx = body.indexOf('\n---\n', 4)
    if (fmEndIdx > 0) {
      const splitAt = fmEndIdx + 5
      return body.slice(0, splitAt) + banner + body.slice(splitAt)
    }
  }
  return banner + body
}

function isSkillEntry(name) {
  return name.endsWith('SKILL.md')
}

async function syncPluginAgents(sources) {
  if (sources.length === 0) return
  await mkdir(agentsOutDir, { recursive: true })
  for (const s of sources) {
    const dest = join(agentsOutDir, s.name)
    await mkdir(dirname(dest), { recursive: true })
    const body = await readFile(s.src, 'utf8')
    const final = injectAgentBanner(body, s.origin, s.name)
    const expectedHash = sha256(final)
    if (shouldSkipWrite(`agents/${s.name}`, expectedHash, dest)) {
      skipStats.agents++
      if (VERBOSE) log(`  agents/  ${s.name}  (skip — unchanged)`)
      continue
    }
    if (existsSync(dest)) {
      await chmod(dest, 0o644).catch(() => {})
    }
    await writeFile(dest, final, 'utf8')
    await chmod(dest, 0o444)
    if (VERBOSE) log(`  agents/  ${s.name}  ← ${s.origin}`)
  }
}

function makeAgentBanner(origin, name) {
  return [
    `<!--`,
    `🔒 LOCKED — managed by clade`,
    `Source: plugins/${origin}/agents/${name}`,
    `Edit at: ${cladeRoot}`,
    `Local edits will be reverted by the next sync.`,
    `-->`,
    ``,
    ``,
  ].join('\n')
}

/**
 * Agent files 也常有 YAML frontmatter（name / description / tools）；banner 必須
 * 注入到 frontmatter 結束之後，否則破壞 YAML parsing。
 */
function injectAgentBanner(body, origin, name) {
  const banner = makeAgentBanner(origin, name)
  if (body.startsWith('---\n')) {
    const fmEndIdx = body.indexOf('\n---\n', 4)
    if (fmEndIdx > 0) {
      const splitAt = fmEndIdx + 5
      return body.slice(0, splitAt) + banner + body.slice(splitAt)
    }
  }
  return banner + body
}

function makeSkillBanner(skill) {
  return [
    `<!--`,
    `🔒 LOCKED — managed by clade`,
    `Source: plugins/hub-core/skills/${skill}/`,
    `Edit at: ${cladeRoot}`,
    `Local edits will be reverted by the next sync.`,
    `-->`,
    ``,
    ``,
  ].join('\n')
}

/**
 * SKILL.md 有 YAML frontmatter，banner 必須注入到 frontmatter 結束之後，
 * 否則破壞 YAML parsing。
 */
function injectSkillBanner(body, skill) {
  const banner = makeSkillBanner(skill)
  if (body.startsWith('---\n')) {
    const fmEndIdx = body.indexOf('\n---\n', 4)
    if (fmEndIdx > 0) {
      const splitAt = fmEndIdx + 5
      return body.slice(0, splitAt) + banner + body.slice(splitAt)
    }
  }
  return banner + body
}

/**
 * 在 content 內找 <!-- CLADE:SNIPPET:<name>:START --> ... END 區塊，
 * 替換中間內容；若不存在 → 附加到檔尾。
 */
function injectMarkerBlock(content, name, body) {
  const start = `<!-- CLADE:SNIPPET:${name}:START -->`
  const end = `<!-- CLADE:SNIPPET:${name}:END -->`
  const block = `${start}\n${body.trimEnd()}\n${end}`
  const re = new RegExp(`${escapeRe(start)}[\\s\\S]*?${escapeRe(end)}`)
  if (re.test(content)) {
    return content.replace(re, block)
  }
  // 附加到檔尾
  const sep = content.endsWith('\n') ? '\n' : '\n\n'
  return content + sep + block + '\n'
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function makeBanner(origin, name) {
  return [
    `<!--`,
    `🔒 LOCKED — managed by clade`,
    `Source: rules/${origin === 'core' ? 'core' : `modules/${origin}`}/${name}`,
    `Edit at: ${cladeRoot}`,
    `Local edits will be reverted by the next sync.`,
    `-->`,
    ``,
    ``,
  ].join('\n')
}

// ─────────────────────────────────────────────────────────
// Check (dry-run drift)
// ─────────────────────────────────────────────────────────

async function checkRules(sources) {
  for (const s of sources) {
    const dest = join(rulesOutDir, s.name)
    const expected = sha256(injectRuleBanner(await readFile(s.src, 'utf8'), s.origin, s.name))
    if (!existsSync(dest)) {
      driftReports.push({ kind: 'missing', file: s.name, origin: s.origin })
      continue
    }
    const actual = sha256(await readFile(dest, 'utf8'))
    if (actual !== expected) {
      driftReports.push({ kind: 'drift', file: s.name, origin: s.origin })
    }
  }
}

async function checkSnippets(sources) {
  if (sources.length === 0) return
  if (!existsSync(claudeMdPath)) {
    driftReports.push({ kind: 'missing', file: 'CLAUDE.md', origin: 'core-snippets' })
    return
  }
  const content = await readFile(claudeMdPath, 'utf8')
  for (const s of sources) {
    const body = await readFile(s.src, 'utf8')
    const start = `<!-- CLADE:SNIPPET:${s.name}:START -->`
    const end = `<!-- CLADE:SNIPPET:${s.name}:END -->`
    const re = new RegExp(`${escapeRe(start)}\\n([\\s\\S]*?)\\n${escapeRe(end)}`)
    const m = content.match(re)
    if (!m) {
      driftReports.push({ kind: 'snippet-missing', file: 'CLAUDE.md', origin: s.name })
    } else if (m[1].trim() !== body.trim()) {
      driftReports.push({ kind: 'snippet-drift', file: 'CLAUDE.md', origin: s.name })
    }
  }
}

async function checkPluginScripts(sources) {
  for (const s of sources) {
    const dest = join(scriptsOutDir, s.name)
    const expected = await sha(s.src)
    if (!existsSync(dest)) {
      driftReports.push({ kind: 'script-missing', file: s.name, origin: s.origin })
      continue
    }
    const actual = await sha(dest)
    if (actual !== expected) {
      driftReports.push({ kind: 'script-drift', file: s.name, origin: s.origin })
    }
  }
}

async function checkPluginCommands(sources) {
  for (const s of sources) {
    const dest = join(commandsOutDir, s.name)
    const body = await readFile(s.src, 'utf8')
    const expected = sha256(injectCommandBanner(body, s.origin, s.name))
    if (!existsSync(dest)) {
      driftReports.push({ kind: 'command-missing', file: s.name, origin: s.origin })
      continue
    }
    const actual = sha256(await readFile(dest, 'utf8'))
    if (actual !== expected) {
      driftReports.push({ kind: 'command-drift', file: s.name, origin: s.origin })
    }
  }
}

async function checkPluginSkills(sources) {
  for (const s of sources) {
    const dest = join(skillsOutDir, s.name)
    const body = await readFile(s.src, 'utf8')
    const expected = sha256(isSkillEntry(s.name) ? injectSkillBanner(body, s.skill) : body)
    if (!existsSync(dest)) {
      driftReports.push({ kind: 'skill-missing', file: s.name, origin: `hub-core/${s.skill}` })
      continue
    }
    const actual = sha256(await readFile(dest, 'utf8'))
    if (actual !== expected) {
      driftReports.push({ kind: 'skill-drift', file: s.name, origin: `hub-core/${s.skill}` })
    }
  }
}

async function checkOrphans(sources) {
  if (!existsSync(rulesOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await readdir(rulesOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (!expected.has(f)) {
      orphanReports.push({ kind: 'rule', file: f })
    }
  }
}

/**
 * 掃 .claude/hooks/ 內的 .sh 殘骸。
 * 規則：plugin 接管後，consumer 端 .claude/hooks/ 應只剩 ALWAYS_LOCAL_HOOKS + manifest.localHooks。
 * 其他 .sh 一律視為 orphan（很可能是舊架構下手動安裝的 plugin 接管 hook）。
 */
async function checkHookOrphans(manifest) {
  if (!existsSync(hooksOutDir)) return
  const allow = new Set([...ALWAYS_LOCAL_HOOKS, ...(manifest.localHooks || [])])
  const present = (await readdir(hooksOutDir)).filter((f) => f.endsWith('.sh'))
  for (const f of present) {
    if (!allow.has(f)) {
      orphanReports.push({ kind: 'hook', file: f })
    }
  }
}

/**
 * 掃 .claude/commands/ 內的 .md 殘骸。
 *
 * 與 hooks 不同：commands/ 是 consumer + 中央倉共用空間，consumer 可以自己加
 * local commands（例如 deploy 相關的 freeze.md / canary.md / ship.md 之類業務
 * command），那些**不**該被視為 orphan。
 *
 * 因此採 banner-aware 策略：只把帶 LOCKED + Source: plugins/<x>/commands/
 * banner 的檔案視為「曾被 clade 散播但 source 已不在」的孤兒。Consumer 自家
 * commands 沒這 banner，永遠安全。
 */
async function checkCommandOrphans(sources) {
  if (!existsSync(commandsOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await listFilesRecursive(commandsOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (expected.has(f)) continue
    const head = (await readFile(join(commandsOutDir, f), 'utf8')).slice(0, 500)
    if (isCladeManagedCommand(head)) {
      orphanReports.push({ kind: 'command', file: f })
    }
  }
}

function isCladeManagedCommand(head) {
  return (
    head.includes('🔒 LOCKED — managed by clade') &&
    /Source:\s+plugins\/[\w-]+\/commands\//.test(head)
  )
}

async function checkPluginAgents(sources) {
  for (const s of sources) {
    const dest = join(agentsOutDir, s.name)
    const body = await readFile(s.src, 'utf8')
    const expected = sha256(injectAgentBanner(body, s.origin, s.name))
    if (!existsSync(dest)) {
      driftReports.push({ kind: 'agent-missing', file: s.name, origin: s.origin })
      continue
    }
    const actual = sha256(await readFile(dest, 'utf8'))
    if (actual !== expected) {
      driftReports.push({ kind: 'agent-drift', file: s.name, origin: s.origin })
    }
  }
}

/**
 * 與 commands 同策略：banner-aware 的 orphan 偵測。Consumer 自家 agents
 * （沒有 LOCKED + Source: plugins/<x>/agents/ banner）安全，不被列為 orphan。
 */
async function checkAgentOrphans(sources) {
  if (!existsSync(agentsOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await listFilesRecursive(agentsOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (expected.has(f)) continue
    const head = (await readFile(join(agentsOutDir, f), 'utf8')).slice(0, 500)
    if (isCladeManagedAgent(head)) {
      orphanReports.push({ kind: 'agent', file: f })
    }
  }
}

function isCladeManagedAgent(head) {
  return (
    head.includes('🔒 LOCKED — managed by clade') &&
    /Source:\s+plugins\/[\w-]+\/agents\//.test(head)
  )
}

async function checkLegacyPrettierIgnore() {
  const legacy = join(consumerRoot, '.prettierignore')
  if (existsSync(legacy)) {
    driftReports.push({
      kind: 'legacy-prettierignore',
      file: '.prettierignore',
      origin: 'rules/core/code-style.md (禁用清單)',
    })
  }
}

async function checkRuleFrontmatterHygiene(sources) {
  for (const s of sources) {
    const content = await readFile(s.src, 'utf8')
    const lines = content.split('\n')
    const sourceHasFrontmatter = lines[0] === '---'
    if (sourceHasFrontmatter) {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i] === '---') break
        if (lines[i].startsWith('globs:')) {
          driftReports.push({
            kind: 'rule-frontmatter-globs',
            file: s.name,
            origin: `${s.origin} (frontmatter line ${i + 1})`,
          })
          break
        }
      }
    }
    if (lines.length > RULE_LINE_WARN_THRESHOLD) {
      warningReports.push({
        kind: 'rule-too-long',
        file: s.name,
        origin: s.origin,
        detail: `${lines.length} lines (warn threshold ${RULE_LINE_WARN_THRESHOLD})`,
      })
    }
    // Regression guard：source 有 frontmatter 時，projection 開頭必須仍是
    // frontmatter（`---`），不能是 banner（`<!--`）— 否則 Claude Code 的
    // frontmatter parser 會看不到 paths，整檔變 unconditional always-load。
    if (sourceHasFrontmatter) {
      const dest = join(rulesOutDir, s.name)
      if (existsSync(dest)) {
        const projection = await readFile(dest, 'utf8')
        if (!projection.startsWith('---\n')) {
          driftReports.push({
            kind: 'rule-projection-frontmatter-buried',
            file: s.name,
            origin: `${s.origin} → ${rel(dest)}`,
            detail: 'projection 開頭不是 `---`；banner 推走了 frontmatter，paths 失效',
          })
        }
      }
    }
  }
  await checkConsumerLocalRulesHygiene()
}

async function checkConsumerLocalRulesHygiene() {
  const localDir = join(rulesOutDir, 'local')
  if (!existsSync(localDir)) return
  const entries = await readdir(localDir, { withFileTypes: true })
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue
    const file = join(localDir, e.name)
    const content = await readFile(file, 'utf8')
    const lines = content.split('\n')
    if (lines[0] !== '---') continue
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') break
      if (lines[i].startsWith('globs:')) {
        warningReports.push({
          kind: 'consumer-local-rule-globs',
          file: `.claude/rules/local/${e.name}`,
          origin: `consumer (audit-only)`,
          detail: `frontmatter line ${i + 1}: 跑 \`node ${cladeRoot}/scripts/codemods/rules-globs-to-paths.mjs --target .claude/rules/local --apply\` 修`,
        })
        break
      }
    }
  }
}

async function reportDrift() {
  let exitCode = 0

  if (driftReports.length) {
    log('')
    log('=== Drift detected ===')
    for (const r of driftReports) {
      log(`  [${r.kind}] ${r.file}  (origin: ${r.origin})`)
    }
    log('')
    log('修正：在 consumer repo 跑 `pnpm hub:sync`，或於中央倉改完源檔後 `pnpm hub:update`')
    exitCode = 2
  }

  if (orphanReports.length) {
    log('')
    log('=== Orphans (不在 manifest 內) ===')
    for (const r of orphanReports) {
      log(`  [${r.kind}] ${r.file}`)
    }
    log('')
    log('修正：跑 `pnpm hub:doctor --prune` 清除')
    if (exitCode === 0) exitCode = 2
  }

  if (warningReports.length) {
    log('')
    log('=== Warnings (non-blocking) ===')
    for (const r of warningReports) {
      log(`  [${r.kind}] ${r.file}  (${r.detail}; origin: ${r.origin})`)
    }
    log('')
    log('修正：拆檔成 main + path-scoped reference，或如場景單一可保留並在 commit message 註明')
  }

  if (exitCode === 0) log('✓ no drift, no orphans')
  process.exit(exitCode)
}

// ─────────────────────────────────────────────────────────
// Prune
// ─────────────────────────────────────────────────────────

async function pruneOrphans(sources) {
  if (!existsSync(rulesOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await readdir(rulesOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (!expected.has(f)) {
      const target = join(rulesOutDir, f)
      await chmod(target, 0o644).catch(() => {})
      await rm(target)
      log(`  pruned  rules/${f}`)
    }
  }
}

async function pruneHookOrphans(manifest) {
  if (!existsSync(hooksOutDir)) return
  const allow = new Set([...ALWAYS_LOCAL_HOOKS, ...(manifest.localHooks || [])])
  const present = (await readdir(hooksOutDir)).filter((f) => f.endsWith('.sh'))
  for (const f of present) {
    if (!allow.has(f)) {
      const target = join(hooksOutDir, f)
      await chmod(target, 0o644).catch(() => {})
      await rm(target)
      log(`  pruned  hooks/${f}`)
    }
  }
}

/**
 * 比照 checkCommandOrphans 的 banner-aware 策略：只刪帶 LOCKED banner 的 .md，
 * consumer 自家 commands 安全。
 */
async function pruneCommandOrphans(sources) {
  if (!existsSync(commandsOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await listFilesRecursive(commandsOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (expected.has(f)) continue
    const target = join(commandsOutDir, f)
    const head = (await readFile(target, 'utf8')).slice(0, 500)
    if (!isCladeManagedCommand(head)) continue
    await chmod(target, 0o644).catch(() => {})
    await rm(target)
    log(`  pruned  commands/${f}`)
  }
}

/**
 * 比照 pruneCommandOrphans 的 banner-aware 策略：只刪帶 LOCKED banner 的 .md，
 * consumer 自家 agents 安全。涵蓋 references/ 子目錄。
 */
async function pruneAgentOrphans(sources) {
  if (!existsSync(agentsOutDir)) return
  const expected = new Set(sources.map((s) => s.name))
  const present = (await listFilesRecursive(agentsOutDir)).filter((f) => f.endsWith('.md'))
  for (const f of present) {
    if (expected.has(f)) continue
    const target = join(agentsOutDir, f)
    const head = (await readFile(target, 'utf8')).slice(0, 500)
    if (!isCladeManagedAgent(head)) continue
    await chmod(target, 0o644).catch(() => {})
    await rm(target)
    log(`  pruned  agents/${f}`)
  }
}

// ─────────────────────────────────────────────────────────
// State (.hub-state.json)
// ─────────────────────────────────────────────────────────

async function writeState(
  ruleSources,
  pluginScriptSources = [],
  pluginSkillSources = [],
  pluginCommandSources = [],
  pluginAgentSources = [],
) {
  const checksums = {}
  for (const s of ruleSources) {
    const dest = join(rulesOutDir, s.name)
    if (existsSync(dest)) {
      checksums[`rules/${s.name}`] = sha256(await readFile(dest, 'utf8'))
    }
  }
  for (const s of pluginScriptSources) {
    const dest = join(scriptsOutDir, s.name)
    if (existsSync(dest)) {
      checksums[`scripts/${s.name}`] = await sha(dest)
    }
  }
  for (const s of pluginSkillSources) {
    const dest = join(skillsOutDir, s.name)
    if (existsSync(dest)) {
      checksums[`skills/${s.name}`] = await sha(dest)
    }
  }
  for (const s of pluginCommandSources) {
    const dest = join(commandsOutDir, s.name)
    if (existsSync(dest)) {
      checksums[`commands/${s.name}`] = await sha(dest)
    }
  }
  for (const s of pluginAgentSources) {
    const dest = join(agentsOutDir, s.name)
    if (existsSync(dest)) {
      checksums[`agents/${s.name}`] = await sha(dest)
    }
  }
  const state = {
    cladeRoot,
    syncedAt: new Date().toISOString(),
    checksums,
  }
  await mkdir(stateDir, { recursive: true })
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

async function locateCladeRoot() {
  const candidates = [
    process.env.CLADE_HOME,
    join(homedir(), 'clade'),
    join(homedir(), 'offline', 'clade'),
  ].filter(Boolean)

  for (const p of candidates) {
    const resolved = resolve(p)
    if (existsSync(join(resolved, '.claude-plugin', 'marketplace.json'))) {
      return resolved
    }
  }
  fail(`找不到 clade repo。設 CLADE_HOME 環境變數，或 clone 到 ~/clade / ~/offline/clade`)
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

async function sha(path) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
    .slice(0, 16)
}

function rel(p) {
  return relative(consumerRoot, p) || p
}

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
