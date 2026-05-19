/**
 * vendor-targets.mjs — 共用的 sync-vendor 散播路徑清單
 *
 * 把「clade vendor 寫到 consumer 哪些 dest 路徑」的計算抽出來，給：
 *   - sync-vendor.mjs (實際寫入)
 *   - propagate.mjs propagateAutoCommitFlow (reset + git add 範圍判定)
 *
 * 純讀函式，不寫任何檔案。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isStarterConsumer } from './consumer-detect.mjs'

function isImprovementLoopEnabled(consumerRoot, cladeRoot) {
  try {
    const registryPath = join(cladeRoot, 'registry', 'consumers.json')
    if (!existsSync(registryPath)) return false
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'))
    let originUrl = ''
    try {
      originUrl = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
        cwd: consumerRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {}
    if (!originUrl) return false
    const repoMatch = originUrl.match(/[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/)
    if (!repoMatch) return false
    const entry = registry.consumers.find((c) => c.repo_id === repoMatch[1])
    return entry?.improvement_loop_enabled === true
  } catch {
    return false
  }
}

function improvementLoopTargets(cladeRoot, consumerRoot) {
  const t = []
  // Same-name shims (bin/) — projected with executable bit preserved by sync-vendor's copyFile.
  for (const name of ['vp', 'clade-gate']) {
    t.push({
      src: join(cladeRoot, 'bin', name),
      dest: join(consumerRoot, '.clade', 'bin', name),
      label: `.clade/bin/${name}`,
      mode: 0o755,
    })
  }
  // Signal pipeline (schema + redaction + fixtures + ledger writer + shim core).
  for (const f of ['schema.json', 'redact.mjs', 'ledger-writer.mjs', 'shim-core.mjs']) {
    t.push({
      src: join(cladeRoot, 'vendor', 'signals', f),
      dest: join(consumerRoot, '.clade', 'signals', f),
      label: `.clade/signals/${f}`,
    })
  }
  t.push({
    src: join(cladeRoot, 'vendor', 'signals', 'fixtures', 'secret-patterns.json'),
    dest: join(consumerRoot, '.clade', 'signals', 'fixtures', 'secret-patterns.json'),
    label: '.clade/signals/fixtures/secret-patterns.json',
  })
  // Digest + closure scanner + pre-commit signal adapter.
  for (const f of ['improvement-digest.mjs', 'closure-scanner.mjs', 'emit-pre-commit-signal.mjs']) {
    t.push({
      src: join(cladeRoot, 'vendor', 'scripts', f),
      dest: join(consumerRoot, '.clade', 'scripts', f),
      label: `.clade/scripts/${f}`,
    })
  }
  // Consumer registry (read-only copy; consumer-side digest reads this).
  t.push({
    src: join(cladeRoot, 'registry', 'consumers.json'),
    dest: join(consumerRoot, '.clade', 'registry', 'consumers.json'),
    label: '.clade/registry/consumers.json',
  })
  return t
}

/**
 * @param {{ consumerRoot: string, cladeRoot: string, manifest: object }} opts
 * @returns {Promise<Array<{ src: string, dest: string, label: string }>>}
 */
export async function listVendorTargets({ consumerRoot, cladeRoot, manifest }) {
  const utilsDir = manifest?.paths?.utils

  const improvementLoopOn = isImprovementLoopEnabled(consumerRoot, cladeRoot)
  const starterOnly = isStarterConsumer(consumerRoot)
  const targets = [
    ...(improvementLoopOn ? improvementLoopTargets(cladeRoot, consumerRoot) : []),
    // starter-only: 公開 repo 需自證 0 clade leak。其他 consumer 不需這支 audit。
    ...(starterOnly
      ? [
          {
            src: join(cladeRoot, 'vendor', 'scripts', 'audit-clade-leak.mjs'),
            dest: join(consumerRoot, 'scripts', 'audit-clade-leak.mjs'),
            label: 'scripts/audit-clade-leak.mjs',
          },
        ]
      : []),
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'audit-ux-drift.mts'),
      dest: join(consumerRoot, 'scripts', 'audit-ux-drift.mts'),
      label: 'scripts/audit-ux-drift.mts',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'audit-test-scripts.mjs'),
      dest: join(consumerRoot, 'scripts', 'audit-test-scripts.mjs'),
      label: 'scripts/audit-test-scripts.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'review-gui.mts'),
      dest: join(consumerRoot, 'scripts', 'review-gui.mts'),
      label: 'scripts/review-gui.mts',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'wt-helper.mjs'),
      dest: join(consumerRoot, 'scripts', 'wt-helper.mjs'),
      label: 'scripts/wt-helper.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'claim-helper.mjs'),
      dest: join(consumerRoot, 'scripts', 'claim-helper.mjs'),
      label: 'scripts/claim-helper.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'git-merge-clade-regenerate.mjs'),
      dest: join(consumerRoot, 'scripts', 'git-merge-clade-regenerate.mjs'),
      label: 'scripts/git-merge-clade-regenerate.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'locked-projection.mjs'),
      dest: join(consumerRoot, 'scripts', 'locked-projection.mjs'),
      label: 'scripts/locked-projection.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'stash-reconcile.mjs'),
      dest: join(consumerRoot, 'scripts', 'stash-reconcile.mjs'),
      label: 'scripts/stash-reconcile.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'scripts', 'handoff-drift-scan.mjs'),
      dest: join(consumerRoot, 'scripts', 'handoff-drift-scan.mjs'),
      label: 'scripts/handoff-drift-scan.mjs',
    },
    ...(await collectDirTargets(
      join(cladeRoot, 'vendor', 'scripts', 'spectra-advanced'),
      join(consumerRoot, 'scripts', 'spectra-advanced'),
      'scripts/spectra-advanced',
    )),
    // Manual-review enforcement patterns.json (single source-of-truth shared
    // between post-propose-manual-review-check.sh hook and review-gui.mts).
    // Propagated to the same relative path in consumers so both consumers can
    // load it via fs.readFile + jq with no path divergence.
    {
      src: join(cladeRoot, 'vendor', 'snippets', 'manual-review-enforcement', 'patterns.json'),
      dest: join(consumerRoot, 'vendor', 'snippets', 'manual-review-enforcement', 'patterns.json'),
      label: 'vendor/snippets/manual-review-enforcement/patterns.json',
    },
    // oxc-shared lint/fmt baseline preset — imported by consumer vite.config.ts
    // for `lint` / `fmt` blocks. See vendor/oxc-shared/README.md for usage.
    {
      src: join(cladeRoot, 'vendor', 'oxc-shared', 'preset.mjs'),
      dest: join(consumerRoot, 'vendor', 'oxc-shared', 'preset.mjs'),
      label: 'vendor/oxc-shared/preset.mjs',
    },
    {
      src: join(cladeRoot, 'vendor', 'oxc-shared', 'README.md'),
      dest: join(consumerRoot, 'vendor', 'oxc-shared', 'README.md'),
      label: 'vendor/oxc-shared/README.md',
    },
    ...(await collectDirTargets(
      join(cladeRoot, 'vendor', 'scripts', 'pre-commit'),
      join(consumerRoot, 'scripts', 'pre-commit'),
      'scripts/pre-commit',
    )),
    ...(await collectDirTargets(
      join(cladeRoot, 'vendor', 'scripts', 'pre-push'),
      join(consumerRoot, 'scripts', 'pre-push'),
      'scripts/pre-push',
    )),
    ...(await collectActionTargets(cladeRoot, consumerRoot)),
  ]

  if (utilsDir) {
    targets.push({
      src: join(cladeRoot, 'vendor', 'utils', 'assert-never.ts'),
      dest: join(consumerRoot, utilsDir, 'assert-never.ts'),
      label: `${utilsDir}/assert-never.ts`,
    })
  }

  return targets
}

async function collectActionTargets(cladeRoot, consumerRoot) {
  const actionsRoot = join(cladeRoot, 'vendor', 'actions')
  if (!existsSync(actionsRoot)) return []
  const list = []
  const entries = await readdir(actionsRoot, { withFileTypes: true })
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const sub = await collectDirTargets(
      join(actionsRoot, e.name),
      join(consumerRoot, '.github', 'actions', e.name),
      `.github/actions/${e.name}`,
    )
    list.push(...sub)
  }
  return list
}

async function collectDirTargets(srcDir, destDir, labelPrefix) {
  if (!existsSync(srcDir)) return []
  const list = []
  await walkDir(srcDir, async (relPath) => {
    list.push({
      src: join(srcDir, relPath),
      dest: join(destDir, relPath),
      label: `${labelPrefix}/${relPath}`,
    })
  })
  return list
}

async function walkDir(root, visit, prefix = '') {
  const entries = await readdir(root, { withFileTypes: true })
  for (const e of entries) {
    const full = join(root, e.name)
    const rel = prefix ? join(prefix, e.name) : e.name
    if (e.isDirectory()) {
      await walkDir(full, visit, rel)
    } else if (e.isFile()) {
      await visit(rel)
    }
  }
}
