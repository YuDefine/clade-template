#!/usr/bin/env node
/**
 * strip-to-clean.mjs — wipe the heavy-example layer down to empty skeleton.
 *
 * Two usage paths for clade-template:
 *
 *   Path A (heavy example):  git clone → use rules/skills as-is or edit
 *   Path B (clean skeleton): git clone → node bin/strip-to-clean.mjs → start fresh
 *
 * This script implements Path B. It removes:
 *
 *   - rules/core/*.md       (53 imported rules, keeps README.md if any)
 *   - rules/modules/        (stack-specific rule modules, if present)
 *   - plugins/hub-core/skills/<skill>/  (each skill dir)
 *
 * Preserves:
 *
 *   - scripts/ + scripts/lib/  (infrastructure layer)
 *   - vendor/                  (oxc preset + improvement-loop scripts)
 *   - registry/consumers.schema.json
 *   - manifest.schema.json
 *   - plugins/hub-core/.claude-plugin/plugin.json  (plugin still installable)
 *   - test/                    (sanitization tests still work without rules)
 *   - LICENSE / README.md / package.json / .gitignore
 *
 * After running, you have a clean clade-template skeleton. Add your own
 * rules to rules/core/, your own skills to plugins/hub-core/skills/, and
 * proceed with publish + propagate.
 *
 * Safety: by default, refuses to run if there are uncommitted changes
 * (so users can git-revert if they change their mind). Use --force to override.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')

const args = process.argv.slice(2)
const FORCE = args.includes('--force')
const DRY_RUN = args.includes('--dry-run')

function fatal(msg) {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

function info(msg) {
  console.log(msg)
}

function checkGitClean() {
  if (FORCE) return
  let status
  try {
    status = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' })
  } catch {
    info('  (not a git repo — skipping clean check)')
    return
  }
  if (status.trim().length > 0) {
    console.error('✗ Working tree has uncommitted changes:')
    console.error(status)
    fatal('Commit or stash first, or re-run with --force to override.')
  }
}

function rmIfExists(relPath, kind) {
  const abs = join(REPO_ROOT, relPath)
  if (!existsSync(abs)) {
    info(`  · ${relPath} (already absent)`)
    return
  }
  if (DRY_RUN) {
    info(`  ✘ ${relPath} (would remove ${kind}) [dry-run]`)
    return
  }
  rmSync(abs, { recursive: true, force: true })
  info(`  ✘ ${relPath} (removed ${kind})`)
}

function stripRulesCore() {
  const dir = join(REPO_ROOT, 'rules/core')
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue
    if (name === 'README.md') continue
    rmIfExists(`rules/core/${name}`, 'file')
  }
}

function stripPluginSkills() {
  const dir = join(REPO_ROOT, 'plugins/hub-core/skills')
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (!statSync(abs).isDirectory()) continue
    rmIfExists(`plugins/hub-core/skills/${name}`, 'dir')
  }
}

info(`strip-to-clean: wiping example content from ${REPO_ROOT}${DRY_RUN ? ' [dry-run]' : ''}`)
checkGitClean()
info('')
info('Removing rules/core/ markdown files (keep README.md):')
stripRulesCore()
info('')
info('Removing rules/modules/ (stack-specific):')
rmIfExists('rules/modules', 'dir')
info('')
info('Removing plugins/hub-core/skills/ skill dirs:')
stripPluginSkills()
info('')

if (DRY_RUN) {
  info('Dry-run complete. Re-run without --dry-run to apply.')
  process.exit(0)
}

info('Done. You now have a clean clade-template skeleton.')
info('')
info('Next steps:')
info('  1. Add your own rules to rules/core/')
info('  2. Add your own skills to plugins/hub-core/skills/<name>/SKILL.md')
info('  3. Edit registry/consumers.json to register your consumer projects')
info('  4. Run: node scripts/publish.mjs patch')
info('  5. Run: node scripts/propagate.mjs')
