import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const CLADE_GITIGNORE_COMMENT = '# Clade local runtime state'
export const CLADE_GITIGNORE_ENTRIES = ['.claude/.commit.lock', 'codex/']

export async function ensureCladeGitignore({ consumerRoot, dryRun = false, log = () => {} }) {
  const dest = join(consumerRoot, '.gitignore')
  const content = existsSync(dest) ? await readFile(dest, 'utf8') : ''
  const missing = CLADE_GITIGNORE_ENTRIES.filter((entry) => !hasLine(content, entry))

  log(`▸ patch .gitignore (Clade runtime state)`)
  if (missing.length === 0) {
    log(`  already ok`)
    return { changed: false, missing }
  }

  log(`  add ${missing.join(', ')}`)
  if (dryRun) return { changed: true, missing }

  await writeFile(dest, appendGitignoreEntries(content, missing), 'utf8')
  return { changed: true, missing }
}

function hasLine(content, expected) {
  return content.split(/\r?\n/).some((line) => line.trim() === expected)
}

function appendGitignoreEntries(content, entries) {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const additions = []

  if (!lines.some((line) => line.trim() === CLADE_GITIGNORE_COMMENT)) {
    additions.push(CLADE_GITIGNORE_COMMENT)
  }
  additions.push(...entries)

  let next = normalized
  if (next.length > 0 && !next.endsWith('\n')) next += '\n'
  if (next.trim().length > 0) next += '\n'
  return `${next}${additions.join('\n')}\n`
}
