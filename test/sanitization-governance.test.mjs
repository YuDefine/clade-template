import test from 'node:test'
import assert from 'node:assert/strict'

import { detectForbiddenTokens, sanitizeText } from '../scripts/lib/sanitization-governance.mjs'

const SAMPLE_PROFILE = {
  consumer_name_map: {
    // Three aliases for the same logical consumer; longest must match first.
    'acme-corp-frontend': '<consumer-a>',
    'acme-frontend': '<consumer-a>',
    acme: '<consumer-a>',
    // Second consumer + a client name
    'beta-platform': '<consumer-b>',
    'wonka-industries': '<client-w>',
  },
  personal_redactions: {
    '/Users/jane/.local/bin/': '<HOME>/.local/bin/',
    '/Users/jane/work/central-hub': '<central-hub-repo>',
    '/Users/jane/work/': '<work>/',
    '/Users/jane/': '~/',
    'jane.doe@example.com': '<maintainer-email>',
    'example.com': '<maintainer-domain>',
  },
  strip_marker_prefix: 'public',
  forbidden_tokens: ['INTERNAL_SECRET_KEY'],
}

test('consumer name redaction handles prose / table / inline code + longest-first ordering', () => {
  const input = [
    'acme-corp-frontend deploy needs acme baseline; beta-platform follows.',
    '',
    '| consumer | status |',
    '| --- | --- |',
    '| beta-platform | green |',
    '| acme-frontend | yellow |',
    '',
    'Use `acme` as the short alias; wonka-industries 是合作客戶。',
  ].join('\n')

  const { output, warnings, changed } = sanitizeText(input, { profile: SAMPLE_PROFILE })

  assert.equal(changed, true)
  assert.deepEqual(warnings, [])
  assert.match(output, /<consumer-a> deploy needs <consumer-a> baseline/)
  assert.match(output, /<consumer-b> follows/)
  assert.match(output, /\| <consumer-b> \| green \|/)
  assert.match(output, /\| <consumer-a> \| yellow \|/)
  assert.match(output, /`<consumer-a>` as the short alias/)
  assert.match(output, /<client-w> 是合作客戶/)
  for (const token of [
    'acme-corp-frontend',
    'acme-frontend',
    'acme',
    'beta-platform',
    'wonka-industries',
  ]) {
    assert.equal(output.includes(token), false, `output still contains ${token}`)
  }
})

test('personal literal redactions apply long-first ordering', () => {
  const input = [
    'binary at /Users/jane/.local/bin/some-tool',
    'central hub at /Users/jane/work/central-hub/scripts/publish.mjs',
    'monorepo cwd /Users/jane/work/acme-monorepo/',
    'home pointer /Users/jane/.zshrc',
    'contact jane.doe@example.com or domain example.com',
  ].join('\n')

  const { output, warnings } = sanitizeText(input, { profile: SAMPLE_PROFILE })

  assert.deepEqual(warnings, [])
  // Deepest path must match before shorter prefix
  assert.match(output, /<HOME>\/\.local\/bin\/some-tool/)
  assert.match(output, /<central-hub-repo>\/scripts\/publish\.mjs/)
  assert.match(output, /<work>\/<consumer-a>-monorepo\//)
  assert.match(output, /~\/\.zshrc/)
  // Email must precede bare domain
  assert.match(output, /contact <maintainer-email> or domain <maintainer-domain>/)
  // Post-sanitize self-check passes
  assert.equal(detectForbiddenTokens(output, { profile: SAMPLE_PROFILE }).length, 0)
})

test('marker strip handles multi-block + balanced + unbalanced warning', () => {
  const balanced = [
    'public preamble',
    '<!-- public:strip-begin -->',
    'incident block A (acme 2025-12-01)',
    '<!-- public:strip-end -->',
    'middle keep',
    '<!-- public:strip-begin -->',
    'incident block B (beta-platform postmortem)',
    '<!-- public:strip-end -->',
    'tail keep',
  ].join('\n')

  const { output, warnings } = sanitizeText(balanced, { profile: SAMPLE_PROFILE })
  assert.deepEqual(warnings, [])
  assert.equal(output.includes('incident block A'), false)
  assert.equal(output.includes('incident block B'), false)
  assert.match(output, /public preamble\nmiddle keep\ntail keep/)
  assert.equal(output.includes('<!-- public:strip-begin -->'), false)
  assert.equal(output.includes('<!-- public:strip-end -->'), false)

  const unbalanced = [
    'preamble',
    '<!-- public:strip-begin -->',
    'incident A',
    '<!-- public:strip-end -->',
    'middle',
    '<!-- public:strip-begin -->',
    'orphan begin (no closing marker)',
    'tail',
  ].join('\n')

  const result = sanitizeText(unbalanced, { profile: SAMPLE_PROFILE })
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /unbalanced public strip markers: 2 begin vs 1 end/)
  assert.equal(result.output.includes('<!-- public:strip-begin -->'), true)
  assert.equal(result.output.includes('orphan begin'), true)
})

test('profile null short-circuits to no-op (private consumer without profile)', () => {
  const input = 'acme + beta-platform + /Users/jane/'
  const { output, warnings, changed } = sanitizeText(input, { profile: null })
  assert.equal(changed, false)
  assert.deepEqual(warnings, [])
  assert.equal(output, input)
})

test('profile omitted defaults to no-op', () => {
  const input = 'acme + beta-platform + /Users/jane/'
  const { output, warnings, changed } = sanitizeText(input)
  assert.equal(changed, false)
  assert.deepEqual(warnings, [])
  assert.equal(output, input)
})

test('detectForbiddenTokens reports leaks across consumer_name_map + personal + forbidden_tokens', () => {
  const text = 'leftover acme + jane.doe@example.com + INTERNAL_SECRET_KEY leak'
  const hits = detectForbiddenTokens(text, { profile: SAMPLE_PROFILE })
  assert.ok(hits.includes('acme'))
  assert.ok(hits.includes('jane.doe@example.com'))
  assert.ok(hits.includes('INTERNAL_SECRET_KEY'))
})

test('detectForbiddenTokens returns empty for clean text', () => {
  const text = '<consumer-a> + <maintainer-email> only — all redacted already'
  const hits = detectForbiddenTokens(text, { profile: SAMPLE_PROFILE })
  assert.deepEqual(hits, [])
})

test('sanitizeText round-trip is idempotent', () => {
  const input = 'acme uses /Users/jane/work/central-hub at jane.doe@example.com'
  const first = sanitizeText(input, { profile: SAMPLE_PROFILE })
  const second = sanitizeText(first.output, { profile: SAMPLE_PROFILE })
  assert.equal(second.changed, false)
  assert.equal(second.output, first.output)
})

test('profile without strip_marker_prefix skips marker step but still runs name + personal redact', () => {
  const minimalProfile = {
    consumer_name_map: { acme: '<consumer-a>' },
  }
  const input =
    'acme example with <!-- public:strip-begin -->keep me<!-- public:strip-end --> markers'
  const { output, changed } = sanitizeText(input, { profile: minimalProfile })
  assert.equal(changed, true)
  assert.match(output, /<consumer-a> example/)
  // Markers + their content preserved (no marker config in profile)
  assert.match(output, /<!-- public:strip-begin -->keep me<!-- public:strip-end -->/)
})
