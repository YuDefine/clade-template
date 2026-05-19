#!/usr/bin/env node

/**
 * sync-consumer-meta.mjs — clade consumer manifest aggregator
 *
 * For each consumer in consumers.local:
 *   1. Read <consumer>/.claude/consumer-meta.json (declared)
 *   2. Validate against registry/consumer-meta.schema.json
 *   3. Derive facts from <consumer>/package.json, wrangler.toml, nuxt.config.ts
 *   4. Cross-validate declared vs derived vs registry/consumers.json
 *   5. Write registry/consumers-meta.json snapshot
 *
 * Output snapshot is read by clade rules / skills / audit scripts. Treats
 * missing .claude/consumer-meta.json as warning (not error) so consumers adopt
 * incrementally.
 *
 * Exit codes:
 *   0 — all consumers validated cleanly (warnings allowed)
 *   1 — schema validation error or cross-validation error in any consumer
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const repoRoot = join(dirname(__filename), '..')

const SCHEMA_PATH = join(repoRoot, 'registry/consumer-meta.schema.json')
const REGISTRY_PATH = join(repoRoot, 'registry/consumers.json')
const SNAPSHOT_PATH = join(repoRoot, 'registry/consumers-meta.json')
const CONSUMERS_LOCAL = join(repoRoot, 'consumers.local')

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'))
const registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))

const consumerPaths = readConsumersLocal()
const results = { consumers: {} }
let hadHardError = false

for (const { path: consumerPath } of consumerPaths) {
  const entry = processConsumer(consumerPath)
  results.consumers[entry.consumerId] = entry.payload
  if (entry.payload.validation.errors.length > 0) hadHardError = true
}

// Mark consumers in registry that have no local path
for (const c of registry.consumers) {
  if (!results.consumers[c.consumer_id]) {
    results.consumers[c.consumer_id] = {
      declared: null,
      derived: null,
      validation: {
        warnings: [
          `consumer ${c.consumer_id} listed in registry/consumers.json but not in consumers.local — skipped`,
        ],
        errors: [],
      },
    }
  }
}

const snapshot = {
  schemaVersion: '1',
  generatedAt: new Date().toISOString(),
  generator: 'scripts/sync-consumer-meta.mjs',
  schemaRef: 'registry/consumer-meta.schema.json',
  consumers: results.consumers,
}

writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n')

const consumerIds = Object.keys(results.consumers)
const summary = consumerIds
  .map((id) => {
    const v = results.consumers[id].validation
    const tag = v.errors.length > 0 ? '✗' : v.warnings.length > 0 ? '!' : '✓'
    return `  ${tag} ${id} (${v.warnings.length}W ${v.errors.length}E)`
  })
  .join('\n')

process.stdout.write(`[sync-consumer-meta] snapshot → registry/consumers-meta.json\n${summary}\n`)
process.exit(hadHardError ? 1 : 0)

// ── helpers ──────────────────────────────────────────────────────────────

function readConsumersLocal() {
  if (!existsSync(CONSUMERS_LOCAL)) return []
  return readFileSync(CONSUMERS_LOCAL, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((line) => {
      const tokens = line.split(/\s+/)
      return { path: tokens[0] }
    })
}

function processConsumer(consumerPath) {
  const metaPath = join(consumerPath, '.claude/consumer-meta.json')
  const warnings = []
  const errors = []
  let declared = null

  if (existsSync(metaPath)) {
    try {
      declared = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch (e) {
      errors.push(`failed to parse .claude/consumer-meta.json: ${e.message}`)
    }
  } else {
    warnings.push('no .claude/consumer-meta.json found — consumer has not adopted the manifest yet')
  }

  const consumerId = declared?.consumerId ?? deriveConsumerId(consumerPath)

  if (declared) {
    const schemaErrors = validateSchema(declared, schema)
    errors.push(...schemaErrors)
  }

  const derived = deriveFromSources(consumerPath)

  if (declared && errors.length === 0) {
    const cross = crossValidate(declared, derived, registry, consumerPath)
    warnings.push(...cross.warnings)
    errors.push(...cross.errors)
  }

  return {
    consumerId,
    payload: {
      consumerPath,
      declared,
      derived,
      validation: { warnings, errors },
    },
  }
}

function deriveConsumerId(consumerPath) {
  const registryIds = new Set(registry.consumers.map((c) => c.consumer_id))
  const parts = consumerPath.split('/').filter(Boolean)
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 3); i--) {
    if (registryIds.has(parts[i])) return parts[i]
  }
  return parts[parts.length - 1] || 'unknown'
}

function deriveFromSources(consumerPath) {
  const derived = {}
  const pkgPath = join(consumerPath, 'package.json')
  const wranglerPath = join(consumerPath, 'wrangler.toml')

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const fw = detectFramework(pkg)
      if (fw) derived.framework = { ...fw, source: 'package.json:dependencies' }
      if (pkg.packageManager) {
        derived.packageManager = {
          value: pkg.packageManager.split('@')[0],
          source: 'package.json:packageManager',
        }
      }
      derived.devScripts = extractDevScripts(pkg)
      derived.scriptNames = Object.keys(pkg.scripts || {})
    } catch (e) {
      derived.packageJsonError = e.message
    }
  }

  if (existsSync(wranglerPath)) {
    const raw = readFileSync(wranglerPath, 'utf8')
    const match = raw.match(/^\s*name\s*=\s*"([^"]+)"/m)
    if (match) derived.wranglerProjectName = { value: match[1], source: 'wrangler.toml:name' }
  }

  return derived
}

function detectFramework(pkg) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const knownFrameworks = ['nuxt', 'next', 'remix', 'astro', '@sveltejs/kit', 'vite']
  for (const fw of knownFrameworks) {
    if (deps[fw]) return { name: fw, version: deps[fw] }
  }
  return null
}

function extractDevScripts(pkg) {
  const scripts = pkg.scripts || {}
  const out = {}
  for (const [name, cmd] of Object.entries(scripts)) {
    if (name === 'dev' || name.startsWith('dev:')) {
      const portMatch = cmd.match(/--port\s+(\d+)/)
      out[name] = {
        command: cmd,
        port: portMatch ? Number(portMatch[1]) : null,
      }
    }
  }
  return out
}

function crossValidate(declared, derived, registryArg, consumerPath) {
  const warnings = []
  const errors = []

  // consumerId 必須對得上 registry
  const registryEntry = registryArg.consumers.find((c) => c.consumer_id === declared.consumerId)
  if (!registryEntry) {
    errors.push(`declared consumerId "${declared.consumerId}" not found in registry/consumers.json`)
    return { warnings, errors }
  }

  // dev.ports vs package.json dev scripts
  if (derived.devScripts) {
    const declaredPorts = new Set(declared.dev.ports.map((p) => p.port))
    const derivedPorts = new Set(
      Object.values(derived.devScripts)
        .map((s) => s.port)
        .filter((p) => p !== null),
    )
    for (const port of declaredPorts) {
      if (!derivedPorts.has(port)) {
        warnings.push(
          `dev.ports[${port}] not found in any package.json dev script (--port ${port})`,
        )
      }
    }
  }

  // commands vs package.json scripts
  if (derived.scriptNames) {
    const declaredScriptCommands = [
      declared.commands.typecheck,
      declared.commands.lint,
      declared.commands.test,
      declared.commands.build,
      declared.commands.smoke,
      declared.dev.commands.spawn,
      declared.dev.commands.status,
      declared.dev.commands.kill,
    ]
      .filter(Boolean)
      .map((cmd) => {
        const m = cmd.match(/^(?:pnpm|npm run|yarn)\s+([\w:-]+)/)
        return m ? m[1] : null
      })
      .filter(Boolean)

    for (const scriptName of declaredScriptCommands) {
      if (!derived.scriptNames.includes(scriptName)) {
        warnings.push(`declared script "${scriptName}" not found in package.json scripts`)
      }
    }
  }

  // deploy.platform === 'cloudflare-workers' ⇒ wrangler.toml exists
  if (declared.deploy.platform === 'cloudflare-workers' && !derived.wranglerProjectName) {
    warnings.push('deploy.platform=cloudflare-workers but no wrangler.toml name= found')
  }

  // deployTrigger consistency with workflow_model
  if (registryEntry.workflow_model === 'trunk-based') {
    if (!['push-main', 'tag-v', 'manual', 'none'].includes(declared.deploy.deployTrigger)) {
      errors.push(
        `workflow_model=trunk-based but deploy.deployTrigger="${declared.deploy.deployTrigger}" — should be push-main/tag-v/manual/none`,
      )
    }
  }
  if (registryEntry.workflow_model === 'pr-merge-based') {
    if (declared.deploy.deployTrigger !== 'pr-merge') {
      errors.push(
        `workflow_model=pr-merge-based but deploy.deployTrigger="${declared.deploy.deployTrigger}" — should be pr-merge`,
      )
    }
  }

  // database.previewEnvCapability consistency with capabilities.preview_db
  if (registryEntry.capabilities?.preview_db !== null) {
    if (registryEntry.capabilities.preview_db !== declared.database.previewEnvCapability) {
      warnings.push(
        `capabilities.preview_db="${registryEntry.capabilities.preview_db}" but database.previewEnvCapability="${declared.database.previewEnvCapability}" — sync the two`,
      )
    }
  }

  // auth.provider === 'supabase-*' ⇒ @supabase/* dep present
  if (declared.auth.provider.startsWith('supabase-')) {
    const pkg = readPkg(consumerPath)
    const deps = pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {}
    const hasSupabaseDep = Object.keys(deps).some((d) => d.startsWith('@supabase/'))
    if (!hasSupabaseDep) {
      warnings.push(
        `auth.provider=${declared.auth.provider} but no @supabase/* dep in package.json`,
      )
    }
  }

  return { warnings, errors }
}

function readPkg(consumerPath) {
  const p = join(consumerPath, 'package.json')
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

// ── minimal JSON Schema draft-07 validator ──────────────────────────────
// Targets the subset used by registry/consumer-meta.schema.json. Not a full
// implementation — handles type / required / enum / const / pattern /
// minimum / maximum / additionalProperties=false / items / minItems / format.

function validateSchema(value, schemaDef, pathPrefix = '$') {
  const errors = []
  validate(value, schemaDef, pathPrefix, errors)
  return errors
}

function validate(value, schemaDef, path, errors) {
  if (!schemaDef || typeof schemaDef !== 'object') return

  if (schemaDef.type) {
    const types = Array.isArray(schemaDef.type) ? schemaDef.type : [schemaDef.type]
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${actualType(value)}`)
      return
    }
  }

  if (schemaDef.const !== undefined && value !== schemaDef.const) {
    errors.push(
      `${path}: expected const ${JSON.stringify(schemaDef.const)}, got ${JSON.stringify(value)}`,
    )
  }

  if (schemaDef.enum && !schemaDef.enum.includes(value)) {
    errors.push(
      `${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schemaDef.enum)}`,
    )
  }

  if (schemaDef.pattern && typeof value === 'string') {
    if (!new RegExp(schemaDef.pattern).test(value)) {
      errors.push(`${path}: string does not match pattern ${schemaDef.pattern}`)
    }
  }

  if (typeof value === 'number') {
    if (schemaDef.minimum !== null && value < schemaDef.minimum)
      errors.push(`${path}: ${value} < minimum ${schemaDef.minimum}`)
    if (schemaDef.maximum !== null && value > schemaDef.maximum)
      errors.push(`${path}: ${value} > maximum ${schemaDef.maximum}`)
  }

  if (
    schemaDef.type === 'object' ||
    (value && typeof value === 'object' && !Array.isArray(value))
  ) {
    if (schemaDef.required) {
      for (const req of schemaDef.required) {
        if (!(req in value)) errors.push(`${path}: missing required property "${req}"`)
      }
    }
    if (schemaDef.properties) {
      for (const [k, v] of Object.entries(value)) {
        if (k.startsWith('$')) continue
        if (schemaDef.properties[k]) {
          validate(v, schemaDef.properties[k], `${path}.${k}`, errors)
        } else if (schemaDef.additionalProperties === false) {
          errors.push(`${path}: additional property "${k}" not allowed`)
        } else if (typeof schemaDef.additionalProperties === 'object') {
          validate(v, schemaDef.additionalProperties, `${path}.${k}`, errors)
        }
      }
    }
  }

  if (schemaDef.type === 'array' && Array.isArray(value)) {
    if (schemaDef.minItems !== null && value.length < schemaDef.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schemaDef.minItems}`)
    }
    if (schemaDef.items) {
      value.forEach((item, i) => validate(item, schemaDef.items, `${path}[${i}]`, errors))
    }
  }
}

function typeMatches(value, type) {
  if (value === null) return type === 'null'
  if (Array.isArray(value)) return type === 'array'
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  return typeof value === type
}

function actualType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}
