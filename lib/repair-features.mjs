// Deterministic, zero-dependency, bounded B7 structural feature extraction
// for software repair tasks. Never stores paths, identifiers, repo names, or raw text.

import { createHash } from 'node:crypto'

export const FEATURE_SCHEMA = 'repair-shape-7-v1'
export const MIN_BODY_CHARS = 128
export const MAX_BODY_CHARS = 32768
export const FEATURE_NAMES = [
  'log_chars',
  'log_lines',
  'code_line_ratio',
  'log_file_paths',
  'log_call_symbols',
  'repeat_line_ratio',
  'struct_punct_density',
]

const FENCE_RE = /^\s*(?:`{3,}|~{3,})/
const INDENT_CODE_RE = /^(?: {4}|\t|>>> |\.\.\. )/
const FILE_PATH_RE = /[\w.-]+[\\/][\w./\\-]+\.[a-zA-Z]{1,8}\b/g
const SYMBOL_RE = /\b[A-Za-z_]\w*(?=\s*\()|\b[A-Za-z_]\w*(?:\.|::)\w+/g
const LEAD_REPAIR_RE = /^(?:please\s+)?(?:fix|repair|resolve|debug|patch|correct)\b|修复|修好|修正|排查并解决|打补丁/iu
const DIGITS_RE = /\d+/g

// Structural punctuation set: { } ( ) [ ] ; = < > : + *
const STRUCT_PUNCT_CODES = new Set([
  123, 125, 40, 41, 91, 93, 59, 61, 60, 62, 58, 43, 42,
])

export const FEATURE_CODE_HASH = createHash('sha256')
  .update(JSON.stringify({
    schema: FEATURE_SCHEMA,
    minChars: MIN_BODY_CHARS,
    maxChars: MAX_BODY_CHARS,
    names: FEATURE_NAMES,
    fence: FENCE_RE.source,
    indent: INDENT_CODE_RE.source,
    filePath: FILE_PATH_RE.source,
    symbol: SYMBOL_RE.source,
    leadRepair: LEAD_REPAIR_RE.source,
    punct: [...STRUCT_PUNCT_CODES],
  }))
  .digest('hex')

/**
 * Separate a short standalone repair instruction lead paragraph (e.g. a host harness wrapper)
 * from the problem body when present, keeping feature extraction aligned with raw issue bodies.
 */
export function extractRepairBody(prompt, context = null) {
  const raw = String(prompt ?? '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return ''
  // If host supplied context.goal separately and prompt itself is the body, keep prompt as body.
  if (context?.goal && context.goal !== prompt) return raw
  const splitIdx = raw.indexOf('\n\n')
  if (splitIdx > 0 && splitIdx <= 240) {
    const lead = raw.slice(0, splitIdx).trim()
    const rest = raw.slice(splitIdx + 2).trim()
    if (lead && rest.length >= MIN_BODY_CHARS && !lead.includes('\n') && LEAD_REPAIR_RE.test(lead)) {
      return rest
    }
  }
  return raw
}

/**
 * Extract the 7 bounded scalar structural features from a normalized text body.
 * Returns { ok: false, reason, charLength } when outside safe [128, 32768] bounds.
 */
export function extractRepairFeatures(prompt, context = null) {
  const body = extractRepairBody(prompt, context)
  const L = body.length
  if (L < MIN_BODY_CHARS) {
    return { ok: false, reason: 'body_too_short', charLength: L, schema: FEATURE_SCHEMA }
  }
  if (L > MAX_BODY_CHARS) {
    return { ok: false, reason: 'body_too_long', charLength: L, schema: FEATURE_SCHEMA }
  }

  const rawLines = body.split('\n')
  const lines = []
  for (let i = 0; i < rawLines.length; i++) {
    const trimmedEnd = rawLines[i].trimEnd()
    if (trimmedEnd.length > 0) lines.push(trimmedEnd)
  }
  const N = lines.length
  if (N === 0) {
    return { ok: false, reason: 'empty_lines', charLength: L, schema: FEATURE_SCHEMA }
  }

  let fenced = false
  let codeLines = 0
  const normalizedLines = new Set()
  for (let i = 0; i < N; i++) {
    const line = lines[i]
    normalizedLines.add(line.trim().replace(DIGITS_RE, '#'))
    if (FENCE_RE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || INDENT_CODE_RE.test(line)) codeLines++
  }

  const files = new Set(body.match(FILE_PATH_RE) || [])
  const symbols = new Set(body.match(SYMBOL_RE) || [])

  let structPunct = 0
  for (let i = 0; i < L; i++) {
    if (STRUCT_PUNCT_CODES.has(body.charCodeAt(i))) structPunct++
  }

  const values = [
    Math.log1p(L),
    Math.log1p(N),
    codeLines / N,
    Math.log1p(files.size),
    Math.log1p(symbols.size),
    1 - normalizedLines.size / N,
    structPunct / L,
  ]

  if (values.some(v => !Number.isFinite(v))) {
    return { ok: false, reason: 'non_finite_feature', charLength: L, schema: FEATURE_SCHEMA }
  }

  return {
    ok: true,
    schema: FEATURE_SCHEMA,
    charLength: L,
    lineCount: N,
    values,
  }
}
