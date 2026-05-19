/**
 * clade 治理的 npm script 對齊表（package.json scripts.*）。
 *
 * 兩處使用：
 *   - init-consumer.mjs：首次註冊新 consumer 時注入（只在 key 不存在時加）
 *   - propagate.mjs：每次散播時對齊 hub:*；非 hub:* 的 user custom script 只在缺 key 時新增
 *
 * 改這份表會自動隨下次 propagate 推到所有 consumer。
 */

export const HUB_SCRIPTS = {
  'hub:bootstrap': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/bootstrap-hub.mjs',
  'hub:check': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-rules.mjs --check',
  'hub:sync': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/hub-sync.mjs',
  'hub:doctor': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-rules.mjs --check',
  'hub:prune': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-rules.mjs --prune',
  'hub:vendor': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-vendor.mjs',
  'hub:vendor:check': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-vendor.mjs --check',
  'hub:vendor:force': 'node ${CLADE_HOME:-$HOME/offline/clade}/scripts/sync-vendor.mjs --force',
  lint: 'vp lint --deny-warnings',
  format: 'vp fmt --write --ignore-path .oxfmtignore',
  'format:check': 'vp fmt --check --ignore-path .oxfmtignore',
  'review:ui': 'node scripts/review-gui.mts',
  'spectra:audit-screenshots': 'node scripts/spectra-advanced/audit-screenshot-quality.mts',
}

// `check` 不治理 — 各 consumer 客製組合不同（typecheck / vue-components /
// api-logging 等），保留 user 自由度。clade 只統一最小集 lint / format。
export const PRESERVE_EXISTING_SCRIPTS = new Set()
