import { randomUUID } from 'node:crypto'
import {
  appendFileSync, chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { isObject } from './context.mjs'

const SCHEMA_VERSION = 1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IDENTIFIER = /^[a-zA-Z0-9_.:/-]{1,120}$/
const KINDS = ['measured', 'estimated', 'missing']
const STATUSES = ['success', 'failure', 'unknown']
const CRITERION_SOURCES = ['test', 'validator', 'human_review', 'user_confirmation']
const METRIC_KEYS = ['retries', 'inputTokens', 'outputTokens', 'latencyMs', 'costUsd']
const REDACTED_CRITERION = '[redacted]'
const LOCK_STALE_MS = 30_000
const LOCK_MAX_WAIT_MS = 2_000

export const FEEDBACK_SCHEMA = {
  type: 'object',
  required: ['routeId'],
  properties: {
    routeId: { type: 'string', pattern: UUID.source },
    actualModel: { type: 'string', pattern: IDENTIFIER.source },
    adopted: { type: 'boolean', description: 'Whether the user preferred the recommendation' },
    outcome: {
      type: 'object', required: ['status'],
      properties: {
        status: { type: 'string', enum: STATUSES },
        criterion: {
          type: 'object', required: ['description', 'source'],
          properties: {
            description: { type: 'string', minLength: 1, maxLength: 280 },
            source: { type: 'string', enum: CRITERION_SOURCES },
          },
        },
      },
    },
    metrics: {
      type: 'object',
      properties: Object.fromEntries(METRIC_KEYS.map(key => [key, {
        type: 'object', required: ['kind', 'value'],
        properties: {
          kind: { type: 'string', enum: KINDS },
          value: { type: [key.endsWith('Tokens') || key === 'retries' ? 'integer' : 'number', 'null'], minimum: 0 },
        },
      }])),
    },
  },
}

export function feedbackLogPath(path) {
  return resolve(path ?? (process.env.AMR_FEEDBACK_LOG || join(homedir(), '.agent-model-router', 'feedback.jsonl')))
}

function monthShardPath(basePath, date = new Date()) {
  const dir = dirname(basePath)
  const ext = extname(basePath) || '.jsonl'
  const stem = basename(basePath, ext)
  const ym = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
  return join(dir, `${stem}-${ym}${ext}`)
}

function resolveWritePath(basePath, rotate) {
  const mode = rotate ?? process.env.AMR_LOG_ROTATION ?? 'none'
  if (mode === 'monthly') return monthShardPath(basePath)
  return basePath
}

function assertSafeRegularFile(filePath) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) {
    throw new Error('Refusing to write to non-regular or linked feedback log path')
  }
}

function tightenPermissions(filePath) {
  if (process.platform === 'win32') return
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Best-effort on filesystems without POSIX chmod
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

function withLogLock(basePath, fn) {
  const dir = dirname(basePath)
  mkdirSync(dir, { recursive: true })
  const lockPath = `${basePath}.lock`
  const deadline = Date.now() + LOCK_MAX_WAIT_MS
  let fd = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        const st = lstatSync(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for feedback log lock')
      sleepSync(15)
    }
  }
  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch {}
    try { unlinkSync(lockPath) } catch {}
  }
}

function listLogFiles(basePath, includeRotated = true) {
  const files = []
  const dir = dirname(basePath)
  const ext = extname(basePath) || '.jsonl'
  const stem = basename(basePath, ext)
  const shardPattern = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{4}-\\d{2}${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

  if (includeRotated) {
    try {
      const entries = readdirSync(dir)
        .filter(name => shardPattern.test(name))
        .sort()
        .map(name => join(dir, name))
      files.push(...entries)
    } catch {
      // Directory may not exist yet
    }
  }
  files.push(basePath)
  return files
}

function appendEvent(path, fields, { rotate } = {}) {
  return withLogLock(path, () => {
    const target = resolveWritePath(path, rotate)
    mkdirSync(dirname(target), { recursive: true })
    assertSafeRegularFile(target)
    appendFileSync(target, JSON.stringify({
      schemaVersion: SCHEMA_VERSION, timestamp: new Date().toISOString(), ...fields,
    }) + '\n', { encoding: 'utf8', mode: 0o600 })
    tightenPermissions(target)
    return target
  })
}

export function recordRoute(report, { mode = 'recommendation', entrypoint, logPath, rotate } = {}) {
  const routeId = randomUUID()
  try {
    const selected = report.recommendation
    appendEvent(feedbackLogPath(logPath), {
      event: 'route', routeId, mode, entrypoint, policyVersion: report.policyVersion,
      modelProfile: typeof report.modelProfile === 'string' && IDENTIFIER.test(report.modelProfile) ? report.modelProfile : null,
      preset: ['quality', 'balanced', 'budget', 'speed'].includes(report.preset) ? report.preset : 'balanced',
      taskType: report.profile.taskType.value,
      classificationConfidence: {
        value: report.profile.taskType.confidence,
        kind: report.profile.taskType.confidenceKind,
        calibration: report.profile.taskType.calibration,
      },
      complexity: report.profile.complexity.value,
      ambiguity: report.profile.ambiguity.value,
      failureImpact: report.profile.failureImpact.value,
      hold: report.profile.hold,
      recommendation: selected ? {
        model: selected.model, tier: report.ranking[0].tier, effort: selected.effort,
        score: selected.score, scoreKind: selected.scoreKind, calibration: selected.calibration,
      } : null,
    }, { rotate })
    return { ...report, routeId, recording: { status: 'recorded' } }
  } catch {
    return { ...report, routeId: null, recording: { status: 'failed', reason: '无法写入本地反馈日志' } }
  }
}

function normalizeOutcome(input, { redactDescription = false } = {}) {
  const status = input === undefined ? 'unknown' : input?.status
  const criterion = input?.criterion
  if ((input !== undefined && !isObject(input)) || !STATUSES.includes(status)) {
    throw new TypeError('Invalid outcome.status')
  }
  if (status === 'unknown' && criterion === undefined) return { status, criterion: null }
  if (!isObject(criterion) || typeof criterion.description !== 'string' ||
      !criterion.description.trim() || criterion.description.trim().length > 280 ||
      !CRITERION_SOURCES.includes(criterion.source)) {
    throw new TypeError('outcome.criterion requires a description and a supported source')
  }
  return {
    status,
    criterion: {
      description: redactDescription ? REDACTED_CRITERION : criterion.description.trim(),
      source: criterion.source,
    },
  }
}

function normalizeMetrics(input = {}) {
  if (!isObject(input)) throw new TypeError('metrics must be an object')
  return Object.fromEntries(METRIC_KEYS.map(key => {
    const metric = Object.hasOwn(input, key) ? input[key] : { value: null, kind: 'missing' }
    if (!isObject(metric) || !KINDS.includes(metric.kind) || (metric.kind === 'missing'
      ? metric.value !== null
      : !Number.isFinite(metric.value) || metric.value < 0)) {
      throw new TypeError(`Invalid metric: ${key}`)
    }
    if (metric.value !== null && (key.endsWith('Tokens') || key === 'retries') && !Number.isSafeInteger(metric.value)) {
      throw new TypeError(`Metric ${key} must be an integer`)
    }
    return [key, { value: metric.value, kind: metric.kind }]
  }))
}

function normalizeFeedback(input, options = {}) {
  if (!isObject(input) || typeof input.routeId !== 'string' || !UUID.test(input.routeId)) {
    throw new TypeError('A valid routeId is required')
  }
  const { actualModel, adopted } = input
  if (actualModel !== undefined && (typeof actualModel !== 'string' || !IDENTIFIER.test(actualModel))) {
    throw new TypeError('Invalid actualModel')
  }
  if (adopted !== undefined && typeof adopted !== 'boolean') throw new TypeError('adopted must be a boolean')

  const outcome = normalizeOutcome(input.outcome, options)
  const metrics = normalizeMetrics(input.metrics)
  if (!actualModel && (outcome.status !== 'unknown' || adopted === undefined ||
      Object.values(metrics).some(metric => metric.kind !== 'missing'))) {
    throw new TypeError('An actualModel is required for execution feedback; preference-only feedback requires adopted')
  }
  return { routeId: input.routeId.toLowerCase(), adopted: adopted ?? null, actualModel: actualModel ?? null, outcome, metrics }
}

function parseTimeBound(value, name) {
  if (value === undefined || value === null) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value))
  if (!Number.isFinite(ms)) throw new TypeError(`Invalid ${name} timestamp`)
  return ms
}

export function readFeedbackLog(path, { since, until, days, includeRotated = true } = {}) {
  let sinceMs = parseTimeBound(since, 'since')
  const untilMs = parseTimeBound(until, 'until')
  if (days !== undefined && days !== null) {
    if (!Number.isFinite(days) || days <= 0) throw new TypeError('days must be a positive number')
    const cutoff = Date.now() - days * 86_400_000
    sinceMs = sinceMs === null ? cutoff : Math.max(sinceMs, cutoff)
  }

  const candidateFiles = listLogFiles(path, includeRotated)
  const chunks = []
  let readAny = false
  for (const file of candidateFiles) {
    try {
      chunks.push(readFileSync(file, 'utf8'))
      readAny = true
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
  }
  if (!readAny) return { routes: new Map(), feedback: new Map(), malformed: 0, orphaned: 0, missing: true }

  const routes = new Map()
  const feedback = new Map()
  const pendingFeedback = []
  let malformed = 0
  let orphaned = 0

  // Pass 1: parse all lines and collect all routes first so mixed shard/base ordering never drops feedback
  for (const raw of chunks) {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line)
        if (event?.schemaVersion !== SCHEMA_VERSION || typeof event.routeId !== 'string' || !UUID.test(event.routeId)) {
          malformed++
          continue
        }
        const eventMs = event.timestamp ? Date.parse(event.timestamp) : NaN
        const inWindow = (sinceMs === null || (!Number.isNaN(eventMs) && eventMs >= sinceMs)) &&
          (untilMs === null || (!Number.isNaN(eventMs) && eventMs <= untilMs))
        const id = event.routeId.toLowerCase()
        if (event.event === 'route' && ['recommendation', 'shadow'].includes(event.mode) &&
            typeof event.policyVersion === 'string' && Object.hasOwn(event, 'recommendation') &&
            (event.recommendation === null || typeof event.recommendation?.model === 'string') && !routes.has(id)) {
          if (inWindow) routes.set(id, event)
        } else if (event.event === 'feedback') {
          pendingFeedback.push({ id, event, inWindow })
        } else {
          malformed++
        }
      } catch {
        malformed++
      }
    }
  }

  // Pass 2: associate feedback events against the complete routes map
  for (const { id, event, inWindow } of pendingFeedback) {
    if (!routes.has(id)) {
      if (inWindow) orphaned++
      continue
    }
    try {
      if (event.policyVersion !== routes.get(id).policyVersion) throw new TypeError('Mismatched policy version')
      const fields = normalizeFeedback({
        ...event, actualModel: event.actualModel ?? undefined, adopted: event.adopted ?? undefined,
        outcome: { ...event.outcome, criterion: event.outcome?.criterion ?? undefined },
      })
      const prior = feedback.get(id)
      feedback.set(id, {
        adopted: fields.adopted ?? prior?.adopted ?? null,
        execution: fields.actualModel ? fields : prior?.execution ?? null,
      })
    } catch {
      malformed++
    }
  }

  return { routes, feedback, malformed, orphaned }
}

/**
 * Partition an existing single feedback.jsonl file into monthly shards (<stem>-YYYY-MM.jsonl)
 * using shared log lock and atomic temp-file replacement. Preserves 0o600 permissions.
 */
export function rotateFeedbackLog(logPath) {
  const path = feedbackLogPath(logPath)
  return withLogLock(path, () => {
    let raw
    try {
      assertSafeRegularFile(path)
      raw = readFileSync(path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { rotated: 0, shards: [] }
      throw error
    }
    const byShard = new Map()
    let rotated = 0
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      let shardDate = new Date()
      try {
        const parsed = JSON.parse(line)
        if (parsed?.timestamp && Number.isFinite(Date.parse(parsed.timestamp))) {
          shardDate = new Date(parsed.timestamp)
        }
      } catch {
        // Malformed lines still rotate into current month shard so nothing is silently lost
      }
      const shard = monthShardPath(path, shardDate)
      if (!byShard.has(shard)) byShard.set(shard, [])
      byShard.get(shard).push(line)
      rotated++
    }
    if (!rotated) return { rotated: 0, shards: [] }
    for (const [shard, lines] of byShard) {
      mkdirSync(dirname(shard), { recursive: true })
      assertSafeRegularFile(shard)
      let existing = ''
      try {
        existing = readFileSync(shard, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      const tmp = `${shard}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmp, existing + lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
      tightenPermissions(tmp)
      renameSync(tmp, shard)
      tightenPermissions(shard)
    }
    const baseTmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(baseTmp, '', { encoding: 'utf8', mode: 0o600 })
    tightenPermissions(baseTmp)
    renameSync(baseTmp, path)
    tightenPermissions(path)
    return { rotated, shards: [...byShard.keys()].sort() }
  })
}

export function recordFeedback(input, logPath, { rotate } = {}) {
  // Privacy safeguard: redact free-text criterion.description before persisting to disk
  const fields = normalizeFeedback(input, { redactDescription: true })
  const path = feedbackLogPath(logPath)
  const { routes } = readFeedbackLog(path)
  const route = routes.get(fields.routeId)
  if (!route) throw new TypeError('routeId was not found in the local feedback log')
  appendEvent(path, { event: 'feedback', policyVersion: route.policyVersion, ...fields }, { rotate })
  return { recorded: true, routeId: fields.routeId, policyVersion: route.policyVersion }
}
