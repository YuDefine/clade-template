#!/usr/bin/env node
/**
 * audit-template-leak.mjs — CI guard against YuDefine identifier regression.
 *
 * Run from clade-template repo root:
 *   node bin/audit-template-leak.mjs
 *
 * Scans rules/ + plugins/ + scripts/ + vendor/ + docs/ + test/ + README.md
 * for known YuDefine business identifiers. Exits 1 with detailed report if
 * any are found. Wire into CI to catch leaks if someone copies clade content
 * without running sanitization.
 *
 * Why this exists: clade-template was scaffolded by extracting infrastructure
 * + rules + skills from YuDefine/clade (private). All known YuDefine refs
 * were stripped via profile-driven sanitization. This script ensures no
 * regression — e.g. if maintainer copies a new rule from clade and forgets
 * to run the import script with sanitization.
 *
 * Token list is intentionally hardcoded (vs config-driven) because:
 * - List is short and stable (rarely changes)
 * - Config-driven would itself need a leak-detection mechanism (circular)
 * - Hardcode makes the script self-contained — strangers can read + audit
 *   it without external config files
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')

// YuDefine-specific identifiers that must NEVER appear in clade-template
// public distribution. If any of these surfaces in a grep, it's a sanitization
// regression — maintainer probably imported clade content without running
// the sanitization pipeline.
//
// Each entry: { label, pattern: RegExp } — label is the human-readable token
// shown in violation reports; pattern is what we actually match against text.
// Patterns use word boundaries where appropriate to avoid false positives
// (e.g. 'YuDefine/clade' must not match 'YuDefine/clade-template' — the
// clade-template repo URL itself).
const FORBIDDEN_PATTERNS = [
  { label: 'perno', pattern: /\bperno\b/ },
  { label: 'TDMS', pattern: /\bTDMS\b/ },
  { label: 'edge-rag', pattern: /\bedge-rag\b/ },
  { label: 'yudefine.com.tw', pattern: /yudefine\.com\.tw/i },
  { label: 'bigbyte', pattern: /\bbigbyte\b/i },
  { label: 'fongchen', pattern: /\bfongchen\b/i },
  { label: 'nuxt-supabase-starter', pattern: /\bnuxt-supabase-starter\b/ },
  { label: 'nuxt-edge-agentic-rag', pattern: /\bnuxt-edge-agentic-rag\b/ },
  { label: 'yuntech-usr-sroi', pattern: /\byuntech-usr-sroi\b/ },
  { label: '/Users/charles', pattern: /\/Users\/charles/ },
  { label: 'charles@<maintainer-domain>', pattern: /charles@/ },
  // YuDefine/clade (the PRIVATE repo) must not be referenced — but
  // YuDefine/clade-template (THIS repo) is OK. Negative lookahead.
  { label: 'YuDefine/clade (private)', pattern: /YuDefine\/clade(?!-template)/ },
]

// Specific files where matching is OK (e.g. README links to source repo).
// Use absolute path-style relative to repo root.
const EXCEPTIONS = new Set([
  // README references YuDefine/clade as source attribution
  'README.md',
  // LICENSE is MIT boilerplate, mentions copyright holder
  'LICENSE',
  // This audit script itself contains the token list
  'bin/audit-template-leak.mjs',
])

// Dirs to skip entirely
const SKIP_DIRS = new Set(['node_modules', '.git', 'docs/digests'])
// File extensions to scan (rest are binary or auto-generated)
const SCAN_EXTENSIONS = new Set([
  '.md',
  '.mjs',
  '.mts',
  '.js',
  '.ts',
  '.json',
  '.sh',
  '.yml',
  '.yaml',
])

function* walk(dir, baseRel = '') {
  const entries = readdirSync(dir)
  for (const name of entries) {
    const rel = baseRel ? `${baseRel}/${name}` : name
    if (SKIP_DIRS.has(rel) || SKIP_DIRS.has(name)) continue
    const abs = join(dir, name)
    const stat = statSync(abs)
    if (stat.isDirectory()) {
      yield* walk(abs, rel)
    } else if (stat.isFile()) {
      const dot = name.lastIndexOf('.')
      const ext = dot >= 0 ? name.slice(dot) : ''
      if (SCAN_EXTENSIONS.has(ext)) {
        yield { abs, rel }
      }
    }
  }
}

const violations = []
let scanned = 0

for (const { abs, rel } of walk(REPO_ROOT)) {
  scanned += 1
  if (EXCEPTIONS.has(rel)) continue
  let text
  try {
    text = readFileSync(abs, 'utf8')
  } catch {
    continue
  }
  const hits = []
  for (const { label, pattern } of FORBIDDEN_PATTERNS) {
    if (pattern.test(text)) hits.push(label)
  }
  if (hits.length > 0) {
    violations.push({ file: rel, tokens: hits })
  }
}

if (violations.length === 0) {
  console.log(`✓ audit-template-leak: 0 violations (${scanned} files scanned)`)
  process.exit(0)
}

console.error(`✗ audit-template-leak: ${violations.length} files contain forbidden tokens`)
for (const v of violations) {
  console.error(`  ${v.file}: ${v.tokens.join(', ')}`)
}
console.error('')
console.error('Each match is a sanitization regression — verify import pipeline + re-run sanitize.')
process.exit(1)
