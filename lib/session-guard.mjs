import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { feedbackLogPath, readFeedbackLog } from './feedback.mjs'

const DIGEST = /^[a-f0-9]{32}$/
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32)
const WINDOW = 15 * 60_000
const BACKOFF = 30_000
const tiers = ['lite', 'pro', 'flagship']
const codes = new Set(['429', 'rate_limit', 'timeout', 'quota_exhausted'])
const clamp = n => Math.min(1, Math.max(0, n))

export function fingerprint(prompt, workspace) {
  const text = String(prompt ?? '').slice(0, 2048).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
  const grams = new Set()
  const chars = Array.from(text)
  const step = Math.max(1, Math.ceil((chars.length - 2) / 128))
  for (let i = 0; i < Math.max(1, chars.length - 2) && text; i += step) {
    grams.add(hash(workspace + chars.slice(i, i + 3).join('')))
  }
  const retry = Number(/再试|仍然|失败|报错|还是不|重试|没修|又错|卡住|超时|\b(?:error|failed|again|retry|still broken|timeout|429)\b/iu.test(text))
  return { grams: [...grams], length: chars.length, retry }
}

function similarity(a, b) {
  const set = new Set(a)
  let common = 0
  for (const key of b) if (set.has(key)) common++
  return common / Math.max(1, set.size + b.length - common)
}

export function thrashingScore(history, current, failures = 0) {
  const recent = history.slice(-4)
  if (!recent.length || !current.length) return 0
  const comparisons = recent.map(item => similarity(item.grams, current.grams))
  const repetition = comparisons.reduce((s, n) => s + n, 0) / comparisons.length
  const retries = (recent.reduce((s, item) => s + item.retry, current.retry)) / (recent.length + 1)
  const shortening = clamp(1 - current.length / Math.max(1, recent[0].length))
  const score = 0.74 * repetition + 0.26 * retries + 0.13 * shortening + 0.24 * clamp(failures / 2)
  return Math.round(1000 * clamp(score * Math.min(1, recent.length / 2))) / 1000
}

// Replay corrected, unique executions in event order. An expired OPEN allows a probe,
// but only a subsequent successful execution closes the circuit.
export function circuit(events, now, lease = 0) {
  let failures = 0, until = 0, level = 0, last = 0
  for (const { time, success, errorCode } of events) {
    if (!Number.isFinite(time) || time > now || time < now - WINDOW) continue
    if (success) {
      if (time >= until) { failures = 0; level = 0; until = 0 }
      continue
    }
    if (!codes.has(errorCode) || time < until) continue
    if (!level && time - last > 120_000) failures = 0
    failures++
    last = time
    if (failures >= 2 || errorCode === 'quota_exhausted') {
      until = time + Math.min(300_000, BACKOFF * 2 ** Math.min(level++, 4))
    }
  }
  const state = until > now ? 'OPEN' : until ? 'HALF_OPEN' : 'CLOSED'
  const probing = state === 'HALF_OPEN' && lease > now
  const unhealthy = state === 'OPEN' || probing || (state === 'CLOSED' && failures > 0 && now - last < 120_000)
  return { state, failures, unhealthy, probing, retryAfterMs: Math.max(0, (probing ? lease : until) - now) }
}

function observations(log, now, workspace) {
  const events = []
  let failures = 0
  for (const [id, route] of log.routes) {
    const exec = log.feedback.get(id)?.execution
    if (route.mode === 'shadow' || !exec || exec.actualModel !== route.recommendation?.model) continue
    const time = exec.timestampMs
    if (!Number.isFinite(time) || time > now || time < now - WINDOW) continue
    if (route.workspaceHash === workspace && (exec.outcome.status === 'failure' ||
      (exec.metrics.retries.kind === 'measured' && exec.metrics.retries.value > 0))) failures++
    events.push({ model: exec.actualModel, providerHash: route.providerHash, time,
      success: exec.outcome.status === 'success', errorCode: exec.outcome.errorCode })
  }
  return { events: events.sort((a, b) => a.time - b.time), failures }
}

function loadState(path, now) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return { history: [], leases: [] }
  if (!info.isFile() || info.nlink > 1 || info.size > 65536) throw new Error('Invalid guard file')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const history = state.history.slice(-6).map(({ time, length, retry, grams, tier }) => {
    if (![time, length, tier].every(Number.isSafeInteger) || ![0, 1].includes(retry) ||
        !Array.isArray(grams) || grams.length > 128 || !grams.every(g => typeof g === 'string' && DIGEST.test(g))) {
      throw new Error('Invalid guard entry')
    }
    return { time, length, retry, grams, tier }
  }).filter(item => item.time <= now && item.time >= now - WINDOW)
  const leases = state.leases.slice(-64).filter(([id, until]) =>
    typeof id === 'string' && DIGEST.test(id) && Number.isSafeInteger(until) && until > now && until <= now + BACKOFF
  ).map(([id, until]) => [id, until])
  return { history, leases }
}

function updateState(path, now, entry, probes) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const lock = path + '.lock'
  // The exclusive lock doubles as the unpublished file, avoiding a second create
  // and keeping publication atomic. Never wait for another writer.
  let fd = openSync(lock, 'wx', 0o600)
  let published = false
  try {
    const { history, leases } = loadState(path, now)
    const next = { history: [...history, entry].slice(-6), leases: [...leases, ...probes].slice(-64) }
    writeFileSync(fd, JSON.stringify(next))
    closeSync(fd)
    fd = undefined
    renameSync(lock, path)
    published = true
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    if (!published) try { unlinkSync(lock) } catch {}
  }
}

export function prepareGuard(prompt, { cwd = process.cwd(), logPath, now = Date.now(), readOnly = true } = {}) {
  const workspaceHash = hash(process.platform === 'win32' ? resolve(cwd).toLowerCase() : resolve(cwd))
  const logFile = feedbackLogPath(logPath)
  const path = logFile + '.' + workspaceHash + '.guard.json'
  const current = fingerprint(prompt, workspaceHash)
  let events = [], failures = 0, degraded = false, history = [], leases = []
  try {
    const log = readFeedbackLog(logFile, { maxBytes: 256 * 1024 })
    degraded = log.malformed > 0 || Boolean(log.truncated)
    ;({ events, failures } = observations(log, now, workspaceHash))
  } catch { degraded = true }
  try { ({ history, leases } = loadState(path, now)) } catch { degraded = true }
  const score = thrashingScore(history, current, failures)
  return {
    workspaceHash, degraded, score, events, leases, now,
    remember(winner, health, locked) {
      if (readOnly || !winner || !current.length) return
      const probes = []
      if (!locked && health?.model.state === 'HALF_OPEN') probes.push([hash('m:' + winner.model), now + BACKOFF])
      if (!locked && health?.provider.state === 'HALF_OPEN') probes.push([hash('p:' + winner.provider), now + BACKOFF])
      try {
        updateState(path, now, { ...current, time: now, tier: tiers.indexOf(winner.tier) }, probes)
      } catch { this.degraded = true }
    },
  }
}

export function evaluateHealth(pool, guard) {
  const leases = new Map(guard?.leases ?? [])
  const now = guard?.now ?? 0
  const events = guard?.events ?? []
  const models = new Map(), providers = new Map()
  const family = new Map(pool.map(m => [m.id, m.provider]))
  for (const event of events) {
    const provider = event.provider ?? family.get(event.model)
    if (!models.has(event.model)) models.set(event.model, [])
    models.get(event.model).push(event)
    const key = event.providerHash ?? (provider && provider !== 'custom' ? hash('p:' + provider) : null)
    if (key) {
      if (!providers.has(key)) providers.set(key, [])
      providers.get(key).push(event)
    }
  }
  const states = new Map()
  for (const m of pool) {
    const model = circuit(models.get(m.id) ?? [], now, leases.get(hash('m:' + m.id)))
    const key = hash('p:' + m.provider)
    const provider = circuit(providers.get(key) ?? [], now, leases.get(key))
    states.set(m.id, { model, provider, unhealthy: model.unhealthy || provider.unhealthy })
  }
  return states
}

export function healthAlternative(ranking, states) {
  const first = ranking[0]
  if (!first || !states.get(first.id)?.unhealthy) return null
  const eligible = ranking.filter(m => m.tier === first.tier && !states.get(m.id)?.unhealthy)
  return eligible.find(m => m.provider !== first.provider) ?? eligible[0] ?? null
}

export function escalationAdvice(current, ranking, states, score, reason) {
  if (!reason && score < 0.7) return null
  const eligible = ranking.filter(m => !states.get(m.id)?.unhealthy)
  const next = reason ? eligible[0] : eligible.find(m => tiers.indexOf(m.tier) > tiers.indexOf(current?.tier))
  return {
    shouldStartFreshSession: true, currentTier: current?.tier ?? null,
    recommendedNextModel: next?.clientModelId ?? next?.id ?? null,
    reason: reason ?? 'thrashing_detected', thrashingScore: score,
  }
}
