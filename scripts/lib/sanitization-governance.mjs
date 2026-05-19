/**
 * Per-consumer sanitization governance — profile-driven.
 *
 * 為什麼存在：
 * - 中央倉的 rule / skill / commands / agents 內含其他 consumer 業務代號、
 *   maintainer personal path / email、客戶名、具體事故敘事段落。
 * - 對私有 consumer 是必要 context；但對公開散播路徑（例如 public-mirror
 *   consumer 或 fork 出去的開源 starter）會洩漏業務代號 + 私人資訊。
 * - 此 lib 提供 profile-driven sanitization：每個 consumer 在
 *   `registry/consumers.json` 自帶 `sanitization_profile`，propagate.mjs
 *   在投影前查 profile（透過 `consumer-detect.mjs#getConsumerSanitizationProfile`）
 *   並套用。
 *
 * 套用順序（依序，每階對前一階輸出作用）：
 *   1. Marker strip：`<!-- {prefix}:strip-begin --> ... <!-- {prefix}:strip-end -->`
 *      區塊（multi-line, non-greedy 末端對應最近的 end）整段移除。連帶吃掉
 *      前後空白避免留下孤行 gap。
 *   2. Consumer name regex：依長度長到短，避免短 token 先吃掉長 token 子字串。
 *   3. Personal literal redact：依長度長到短逐條 string-replace。
 *   4. Post-sanitize self-check：透過 detectForbiddenTokens 掃殘留。
 *
 * 使用方式：
 *   ```js
 *   import { getConsumerSanitizationProfile } from './consumer-detect.mjs'
 *   import { sanitizeText, detectForbiddenTokens } from './sanitization-governance.mjs'
 *
 *   const profile = getConsumerSanitizationProfile(consumerCwd)
 *   if (profile) {
 *     const { output, warnings, changed } = sanitizeText(text, { profile })
 *     // ...write output back
 *     const leaks = detectForbiddenTokens(output, { profile })
 *     // ...assert leaks.length === 0
 *   }
 *   ```
 */

/**
 * Build a [regex, replacement] list from a profile's consumer_name_map.
 * Keys sorted longest-first (avoids short token consuming long token prefix).
 */
function buildConsumerNamePatterns(consumerNameMap) {
  if (!consumerNameMap) return []
  const entries = Object.entries(consumerNameMap)
  entries.sort((a, b) => b[0].length - a[0].length)
  return entries.map(([token, replacement]) => ({
    pattern: new RegExp(`\\b${escapeRegex(token)}\\b`, 'g'),
    replacement,
    token,
  }))
}

/**
 * Build a [needle, replacement] list from a profile's personal_redactions.
 * Needles sorted longest-first (email before bare domain, deep path before
 * shorter prefix).
 */
function buildPersonalRedactionEntries(personalRedactions) {
  if (!personalRedactions) return []
  const entries = Object.entries(personalRedactions)
  entries.sort((a, b) => b[0].length - a[0].length)
  return entries.map(([needle, replacement]) => ({ needle, replacement }))
}

/**
 * Build strip-marker descriptor for a profile.
 */
function buildStripMarker(prefix) {
  if (!prefix) return null
  const begin = `<!-- ${prefix}:strip-begin -->`
  const end = `<!-- ${prefix}:strip-end -->`
  const escapedPrefix = escapeRegex(prefix)
  return {
    begin,
    end,
    regex: new RegExp(
      `[ \\t]*<!-- ${escapedPrefix}:strip-begin -->[\\s\\S]*?<!-- ${escapedPrefix}:strip-end -->[ \\t]*\\r?\\n?`,
      'g',
    ),
  }
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveProfile(opts) {
  if (opts.profile === null) return null
  if (opts.profile) return opts.profile
  return null
}

/**
 * Sanitize `text` per the supplied profile.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {object|null} [opts.profile]  Profile object from consumers.json.
 *                                      `null` / omitted = no-op (caller should
 *                                      check `getConsumerSanitizationProfile`
 *                                      and skip the call if absent).
 * @returns {{ output: string, warnings: string[], changed: boolean }}
 *          `warnings` 含 unbalanced marker / 殘留 forbidden token 訊息。
 */
export function sanitizeText(text, opts = {}) {
  const profile = resolveProfile(opts)
  const warnings = []

  if (!profile) {
    return { output: text, warnings, changed: false }
  }

  let output = text
  const stripMarker = buildStripMarker(profile.strip_marker_prefix)
  const consumerPatterns = buildConsumerNamePatterns(profile.consumer_name_map)
  const personalEntries = buildPersonalRedactionEntries(profile.personal_redactions)

  // Step 1: marker strip + unbalanced detection
  if (stripMarker) {
    const beginCount = countOccurrences(output, stripMarker.begin)
    const endCount = countOccurrences(output, stripMarker.end)
    if (beginCount !== endCount) {
      warnings.push(
        `unbalanced ${profile.strip_marker_prefix} strip markers: ${beginCount} begin vs ${endCount} end (skipping marker strip; fix markers in source)`,
      )
    } else if (beginCount > 0) {
      output = output.replace(stripMarker.regex, '')
    }
  }

  // Step 2: consumer name regex
  for (const { pattern, replacement } of consumerPatterns) {
    output = output.replace(pattern, replacement)
  }

  // Step 3: personal literal redact
  for (const { needle, replacement } of personalEntries) {
    output = output.split(needle).join(replacement)
  }

  // Step 4: residual leak detection (post-sanitize self-check)
  const residual = detectForbiddenTokens(output, { profile })
  if (residual.length > 0) {
    warnings.push(
      `residual forbidden tokens after sanitize: ${residual.join(', ')} (review sanitization rules)`,
    )
  }

  return { output, warnings, changed: output !== text }
}

/**
 * Forbidden token 掃描（給 sanitize 後 self-check + audit script reuse）。
 *
 * 回傳命中的 token 字面值清單（去重）。
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {object} [opts.profile]  Same semantics as `sanitizeText`.
 * @returns {string[]}
 */
export function detectForbiddenTokens(text, opts = {}) {
  const profile = resolveProfile(opts)
  if (!profile) return []

  const hits = new Set()

  const consumerPatterns = buildConsumerNamePatterns(profile.consumer_name_map)
  for (const { pattern } of consumerPatterns) {
    const match = text.match(pattern)
    if (match) {
      for (const token of match) hits.add(token)
    }
  }

  const personalEntries = buildPersonalRedactionEntries(profile.personal_redactions)
  for (const { needle } of personalEntries) {
    if (text.includes(needle)) hits.add(needle)
  }

  if (Array.isArray(profile.forbidden_tokens)) {
    for (const token of profile.forbidden_tokens) {
      if (text.includes(token)) hits.add(token)
    }
  }

  return Array.from(hits)
}

function countOccurrences(text, needle) {
  if (!needle) return 0
  let count = 0
  let idx = 0
  while ((idx = text.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
}
