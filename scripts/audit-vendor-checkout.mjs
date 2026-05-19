#!/usr/bin/env node

/**
 * audit-vendor-checkout.mjs — vendored GitHub Action checkout 防呆稽核
 *
 * 為什麼存在：
 *   `vendor/actions/<name>/` 在 propagate 時被 sync-vendor.mjs 投影到 consumer
 *   `.github/actions/<name>/`。consumer workflow 引用 `./.github/actions/<name>` 時，
 *   GitHub Actions runner **必須先 actions/checkout** 才能 resolve local action 檔案。
 *   漏 checkout 的症狀：
 *     ##[error]Can't find 'action.yml'... Did you forget to run actions/checkout
 *     before running your local action?
 *
 *   vendor README 寫了 ⚠️ 警告但實證無效（v1.157~v1.159 連續修同類問題），
 *   故升級到機器級 audit：propagate 寫 consumer 前掃 workflow，漏者整個 consumer
 *   的 propagate 中止。consumer 必須先補 checkout 才能繼續同步 clade 變更。
 *
 * 用法：
 *   node scripts/audit-vendor-checkout.mjs              # 跑所有 consumer + 印報告，漏者 exit 1
 *   node scripts/audit-vendor-checkout.mjs --json       # JSON 輸出（CI / automation）
 *   node scripts/audit-vendor-checkout.mjs <path>       # 單一 consumer
 *
 * 整合：propagate.mjs 在 propagateOne 開頭 import auditConsumerWorkflows
 *   呼叫；漏 checkout 整個 consumer 的 propagate 中止。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')

/**
 * 列 clade 內所有 vendored action 名稱（vendor/actions/<name>/ 子目錄名）
 */
export function listVendoredActionNames() {
  const vendorDir = join(repoRoot, 'vendor', 'actions')
  if (!existsSync(vendorDir)) return []
  return readdirSync(vendorDir).filter((name) => statSync(join(vendorDir, name)).isDirectory())
}

/**
 * 掃單一 workflow 檔，回傳「引用 vendored action 但 prior step 缺 checkout」的 findings。
 *
 * Line-based parser（GitHub Actions workflow 實務 indent 都是 2 空格）：
 *   - top-level job 偵測：`^  <name>:\s*$`（兩格縮排 + name + colon + 行尾）
 *   - reset has_checkout per job
 *   - 偵測 `uses: actions/checkout`（任何版本）→ has_checkout = true
 *   - 偵測 `uses: ./.github/actions/<vendored-name>` → 若 !has_checkout 列入 finding
 *   - 忽略 `^\s*#` 純註解行
 */
export function auditWorkflowContent(content, vendoredNames) {
  const findings = []
  const lines = content.split('\n')
  let currentJob = null
  let hasCheckout = false

  const jobStartRe = /^  ([a-zA-Z_][a-zA-Z0-9_-]*):\s*$/
  const checkoutRe = /uses:\s*['"]?actions\/checkout(?:@|['"]|$)/
  const vendoredRe = /uses:\s*['"]?\.\/\.github\/actions\/([a-zA-Z][a-zA-Z0-9_-]*)['"]?\s*$/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*#/.test(line)) continue

    const jm = jobStartRe.exec(line)
    if (jm) {
      currentJob = jm[1]
      hasCheckout = false
      continue
    }

    if (checkoutRe.test(line)) {
      hasCheckout = true
      continue
    }

    const vm = vendoredRe.exec(line)
    if (vm && vendoredNames.includes(vm[1])) {
      if (!hasCheckout) {
        findings.push({
          line: i + 1,
          job: currentJob ?? '(unknown)',
          action: vm[1],
        })
      }
    }
  }

  return findings
}

/**
 * Audit 單一 consumer：掃 .github/workflows/*.yml、回傳 findings array
 *
 * 回傳：[{ workflow: 'e2e.yml', line: 88, job: 'notify-e2e-failure', action: 'discord-deploy-notify' }, ...]
 */
export async function auditConsumerWorkflows(consumerPath, vendoredNames) {
  const workflowsDir = join(consumerPath, '.github', 'workflows')
  if (!existsSync(workflowsDir)) return []

  const allFindings = []
  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))
  for (const file of files) {
    const fullPath = join(workflowsDir, file)
    const content = await readFile(fullPath, 'utf8')
    const findings = auditWorkflowContent(content, vendoredNames)
    for (const f of findings) {
      allFindings.push({ workflow: file, ...f })
    }
  }
  return allFindings
}

/**
 * 格式化 findings 為人類可讀 stderr 訊息
 */
export function formatFindings(consumerPath, findings) {
  if (findings.length === 0) return ''
  const lines = [`✘ ${consumerPath}`]
  for (const f of findings) {
    lines.push(
      `    .github/workflows/${f.workflow}:${f.line}  job=${f.job}  uses=./.github/actions/${f.action}  ← 缺 prior actions/checkout`,
    )
  }
  return lines.join('\n')
}

// ----- CLI -----

async function readConsumersLocal() {
  const file = join(repoRoot, 'consumers.local')
  if (!existsSync(file)) return []
  const text = await readFile(file, 'utf8')
  const consumers = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [path] = line.split(/\s+/)
    if (path) consumers.push(path.replace(/^~/, process.env.HOME ?? '~'))
  }
  return consumers
}

async function main() {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const positional = args.filter((a) => !a.startsWith('--'))

  const vendoredNames = listVendoredActionNames()
  if (vendoredNames.length === 0) {
    if (json) {
      console.log(JSON.stringify({ status: 'noop', reason: 'no vendored actions' }))
    } else {
      console.error('▸ no vendored actions found in vendor/actions/ — nothing to audit')
    }
    process.exit(0)
  }

  const consumers = positional.length > 0 ? positional : await readConsumersLocal()
  if (consumers.length === 0) {
    if (json) {
      console.log(JSON.stringify({ status: 'noop', reason: 'no consumers' }))
    } else {
      console.error('▸ no consumers in consumers.local and no positional path given')
    }
    process.exit(0)
  }

  const report = []
  let totalFindings = 0
  for (const consumer of consumers) {
    if (!existsSync(consumer)) {
      report.push({ consumer, status: 'missing', findings: [] })
      continue
    }
    const findings = await auditConsumerWorkflows(consumer, vendoredNames)
    totalFindings += findings.length
    report.push({
      consumer,
      status: findings.length === 0 ? 'pass' : 'fail',
      findings,
    })
  }

  if (json) {
    console.log(JSON.stringify({ vendoredActions: vendoredNames, totalFindings, report }, null, 2))
    process.exit(totalFindings > 0 ? 1 : 0)
  }

  console.error(`▸ vendored actions: ${vendoredNames.join(', ')}`)
  console.error(`▸ consumers: ${consumers.length}`)
  for (const r of report) {
    if (r.status === 'pass') {
      console.error(`✓ ${r.consumer}`)
    } else if (r.status === 'missing') {
      console.error(`⊘ ${r.consumer}  (path not found, skipping)`)
    } else {
      console.error(formatFindings(r.consumer, r.findings))
    }
  }
  console.error('')
  if (totalFindings > 0) {
    console.error(
      `✘ ${totalFindings} finding(s) — consumer workflow 引用 vendored action 前缺 actions/checkout`,
    )
    console.error('  修法：在該 job 第一個 step 加 `- uses: actions/checkout@v5`，再重跑 propagate')
    process.exit(1)
  }
  console.error(`✓ all ${consumers.length} consumers pass`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`✘ audit-vendor-checkout failed: ${err.message}`)
    process.exit(2)
  })
}
