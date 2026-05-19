/**
 * 共享的 consumer 識別 / sanitization profile lookup helper。
 *
 * 為什麼抽出來：`propagate.mjs` 與 `vendor-targets.mjs` 都需要判斷 starter
 * consumer 與查詢 per-consumer sanitization profile。集中於此避免兩處 drift。
 *
 * 設計原則：**不寫死 maintainer 絕對路徑**。識別 starter 與 sanitization
 * profile lookup 都從 `registry/consumers.json` 推導。這讓 lib 本體可被
 * `clade-template` fork 後直接 reuse，stranger 只需在自己的 registry 註冊
 * 自家 consumer（必要時帶 sanitization_profile）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REGISTRY_PATH = resolve(SCRIPT_DIR, '../../registry/consumers.json')

let cachedRegistry = null
function loadRegistry() {
  if (cachedRegistry) return cachedRegistry
  cachedRegistry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
  return cachedRegistry
}

const normPath = (p) => p.replace(/\/+$/, '')

/**
 * Find the consumers.json entry matching a consumer cwd using structural
 * heuristics. We can't rely on consumers.local (gitignored, per-machine);
 * instead we match by projection_paths layout.
 *
 * Currently supported:
 * - `projection_paths.rules` starts with `template/` → cwd should end with
 *   `/template` (starter-style monorepo consumer where template/ is the
 *   actual scaffold seed).
 * - Other consumers (rules at `.claude/rules/` root) — no reliable
 *   structural match without consumers.local; returns null.
 *
 * This is intentionally narrow: today the only consumer needing structural
 * lookup at runtime is the starter (for sanitization + evlog-presets
 * gating). Other consumers are addressed by their absolute path from
 * consumers.local at the propagate.mjs level.
 */
function findRegistryEntryForCwd(cwd) {
  if (!cwd) return null
  const norm = normPath(cwd)
  const registry = loadRegistry()
  for (const consumer of registry.consumers) {
    const rulesPath = consumer.projection_paths?.rules ?? ''
    if (rulesPath.startsWith('template/')) {
      if (norm.endsWith('/template') && existsSync(resolve(cwd, '.claude/.hub-state.json'))) {
        return consumer
      }
    }
  }
  return null
}

/**
 * Return true iff `cwd` is the starter consumer (the one whose projection
 * layout uses a `template/` subdirectory). Used by `vendor-targets.mjs` to
 * gate starter-only vendor targets (e.g. `template/presets/` evlog presets)
 * and by `propagate.mjs` to gate starter-specific flow branches.
 *
 * Implementation note: starter identity is now derived from
 * `consumers.json` (entry with `projection_paths.rules` under `template/`),
 * not from a hardcoded maintainer absolute path. A fork of this lib in
 * `clade-template` works identically as long as the stranger registers a
 * consumer with the same template/ projection layout.
 */
export function isStarterConsumer(cwd) {
  const entry = findRegistryEntryForCwd(cwd)
  if (!entry) return false
  // Starter identification: template/ projection layout. (Compat with prior
  // STARTER_CONSUMER_PATH hardcode behavior — matches the single registry
  // entry today.)
  return (entry.projection_paths?.rules ?? '').startsWith('template/')
}

/**
 * Return the `sanitization_profile` block for the consumer at `cwd`, or
 * `null` if the consumer doesn't have one (or cwd doesn't structurally
 * match any registered consumer).
 *
 * `sanitization-governance.mjs` consumes the returned profile to drive
 * marker stripping + consumer name redaction + personal literal redaction.
 *
 * Schema: `registry/consumers.schema.json#/.../sanitization_profile`.
 */
export function getConsumerSanitizationProfile(cwd) {
  const entry = findRegistryEntryForCwd(cwd)
  return entry?.sanitization_profile ?? null
}
