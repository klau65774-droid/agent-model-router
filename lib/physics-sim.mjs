import { boundedPhysicsPenalty } from './calibration.mjs'

const bounded = (n, min, max, fallback) => Number.isFinite(n) ? Math.max(min, Math.min(n, max)) : fallback
export function physicsOptions(raw = {}) {
  raw ??= {}
  return {
    qualityShift: bounded(raw.qualityShift, -0.08, 0.08, 0),
    temperature: bounded(raw.temperature, 0.7, 1.3, 1),
    maxPhysicsPenalty: bounded(raw.maxPhysicsPenalty, 0, 10, 6),
    maxTtftMs: bounded(raw.maxTtftMs, 0, 1e9, 1500),
    maxSessionLatencyMs: bounded(raw.maxSessionLatencyMs, 0, 1e12, 90000),
    maxSessionCostUsd: bounded(raw.maxSessionCostUsd, 0, 1e9, 0.15),
    promptCacheHitRatio: bounded(raw.promptCacheHitRatio, 0, 1, null),
  }
}

// Uniformly spaced blocks bound the work on large pasted inputs without just measuring their prefix.
export function estimateTokens(text = '') {
  const n = text?.length ?? 0
  if (!n) return 0
  const blocks = n > 8192 ? 32 : 1
  const width = blocks === 1 ? n : 256
  let units = 0
  for (let block = 0; block < blocks; block++) {
    const from = Math.floor(block * (n - width) / Math.max(1, blocks - 1))
    for (let i = from; i < from + width; i++) {
      const c = text.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdfff) units += 12
      else if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7ff) || c >= 0xff00) units += 8
      else if (c > 127) units += 6
      else if (c > 32 && (c < 48 || (c > 57 && c < 65) || (c > 90 && c < 97) || c > 122)) units += 8
      else units += 3
    }
  }
  return Math.ceil(units * n / (12 * blocks * width))
}

export function trajectory(profile, prompt, options = {}) {
  const r = profile.requirements
  const risk = (profile.workspaceRadar?.blastRadiusScore ?? 0) * (profile.workspaceRadar?.confidence ?? 0)
  const difficulty = profile.complexity.value / 100
  return {
    input: r.inputTokensKind === 'host_provided' || prompt == null ? r.inputTokens : estimateTokens(prompt),
    expectedTurns: Math.min(10, 3 + Math.round(5 * difficulty + 2 * risk)),
    estOutputPerTurn: r.expectedOutputTokens ?? Math.round(180 + 1750 * difficulty + 480 * risk),
    followupTokens: Math.round(100 + 350 * difficulty + 900 * risk),
    cacheHit: (options.promptCacheHitRatio ?? r.cacheHitRate) * (1 - 0.65 * risk),
  }
}

function validPhysics(p) {
  return p && ['baseTtftMs', 'inputCostPer1M', 'outputCostPer1M'].every(k => Number.isFinite(p[k]) && p[k] >= 0)
    && ['prefillTps', 'decodeTps', 'contextSweetSpot'].every(k => Number.isFinite(p[k]) && p[k] > 0)
    && (p.kvDecayAlpha == null || (Number.isFinite(p.kvDecayAlpha) && p.kvDecayAlpha >= 0))
}

export function effectiveDecodeTps(physics, ctxLen) {
  return physics.decodeTps / (1 + (physics.kvDecayAlpha ?? 0.35) * Math.max(0, ctxLen / physics.contextSweetSpot - 0.5))
}

export function simulateSession(model, plan) {
  const p = model?.physics
  const unknown = { physicsKnown: false, degraded: true }
  if (!validPhysics(p)) return unknown
  const { input, expectedTurns, estOutputPerTurn: output, followupTokens, cacheHit } = plan
  let ctx = input, cost = 0, latency = 0
  const turns = []
  const cached = Number.isFinite(model.priceInCached) && model.priceInCached >= 0 ? model.priceInCached : p.inputCostPer1M
  for (let t = 0; t < expectedTurns; t++) {
    // Never cache the newly appended user turn. The initial ratio is a host assumption.
    const reused = (ctx - (t ? followupTokens : 0)) * cacheHit
    const effectivePrefillTokens = ctx - reused
    const ttftMs = p.baseTtftMs + effectivePrefillTokens / p.prefillTps * 1000
    const tps = effectiveDecodeTps(p, ctx)
    const turnMs = ttftMs + output / tps * 1000
    const turnUsd = (effectivePrefillTokens * p.inputCostPer1M + reused * cached + output * p.outputCostPer1M) / 1e6
    latency += turnMs
    cost += turnUsd
    if (!Number.isFinite(latency) || !Number.isFinite(cost)) return unknown
    turns.push({ ctxLen: ctx, effectivePrefillTokens, ttftMs, effectiveDecodeTps: tps, turnMs, turnUsd })
    ctx += output + followupTokens
  }
  const peakContextTokens = ctx - followupTokens
  return {
    physicsKnown: true, expectedTurns, estOutputPerTurn: output, turns, firstTurnTtftMs: turns[0].ttftMs,
    totalSessionLatencyMs: latency, estimatedSessionCostUsd: cost, peakContextTokens,
    contextOverflowRatio: model.contextK > 0 ? Math.max(0, peakContextTokens / (model.contextK * 1000) - 1) : null,
  }
}

export function dominates(a, b) {
  return a.qualityScore >= b.qualityScore && a.totalSessionLatencyMs <= b.totalSessionLatencyMs
    && a.estimatedSessionCostUsd <= b.estimatedSessionCostUsd &&
    (a.qualityScore > b.qualityScore || a.totalSessionLatencyMs < b.totalSessionLatencyMs || a.estimatedSessionCostUsd < b.estimatedSessionCostUsd)
}

export function paretoFrontier(points) {
  const known = points.filter(p => p.physicsKnown !== false &&
    [p.qualityScore, p.totalSessionLatencyMs, p.estimatedSessionCostUsd].every(Number.isFinite))
  const candidates = points.map(point => {
    const comparable = known.includes(point)
    const better = comparable ? known.filter(other => dominates(other, point)) : []
    return { ...point, dominatedBy: [...new Set(better.map(p => p.id))],
      sameTierDominated: better.some(p => p.tier === point.tier), isParetoOptimal: comparable && !better.length }
  })
  const front = candidates.filter(p => p.isParetoOptimal)
  const best = (list, score) => list.reduce((a, b) => !a || score(b) > score(a) ? b : a, null)
  const ceiling = best(front, p => p.qualityScore)
  const viable = front.filter(p => p.qualityScore >= ceiling.qualityScore * 0.8 && !p.contextOverflowRatio)
  const balanced = best(front, p => p.total)
  const roles = {
    balancedOptimal: balanced?.id ?? null, highestCeiling: ceiling?.id ?? null,
    fastestViable: best(viable, p => -p.totalSessionLatencyMs)?.id ?? null,
    cheapestViable: best(viable, p => -p.estimatedSessionCostUsd)?.id ?? null,
  }
  return { candidates, roles }
}

function excess(value, limit) {
  return value > limit ? (value - limit) / (value + limit) : 0
}

export function simulateRanking(ranking, models, plan, limits) {
  const byId = new Map(models.map(m => [m.id, m]))
  const { candidates, roles } = paretoFrontier(ranking.map(({ id, tier, quality, total }) => ({
    id, tier, qualityScore: quality, total, ...simulateSession(byId.get(id), plan),
  })))
  for (const [i, p] of candidates.entries()) {
    const pressure = p.physicsKnown ? {
      ttft: excess(p.firstTurnTtftMs, limits.maxTtftMs),
      latency: excess(p.totalSessionLatencyMs, limits.maxSessionLatencyMs),
      cost: excess(p.estimatedSessionCostUsd, limits.maxSessionCostUsd),
      overflow: Math.min(1, p.contextOverflowRatio ?? 0),
      sameTier: Number(p.sameTierDominated),
    } : {}
    const sum = Object.values(pressure).reduce((s, n) => s + n, 0)
    p.pressure = pressure
    p.physicsPenalty = boundedPhysicsPenalty(limits.maxPhysicsPenalty * (1 - Math.exp(-sum)), ranking[i].calibrationDelta)
  }
  return { candidates, roles }
}

/**
 * Attach Direction 4 agentic session cost forecasts to simulation candidates and,
 * ONLY when `applyGuard === true`, replace toy chat cost pressure with calibrated
 * agentic cost pressure (bounded by `boundedPhysicsPenalty`).
 */
export function integrateAgenticSessionCost(simulation, ranking, forecast, limits, { applyGuard = false } = {}) {
  if (!simulation || !forecast || forecast.status !== 'active') return { appliedGuard: false }
  const rankById = new Map((ranking ?? []).map(item => [item.id, item]))
  let guardUpdated = false
  for (const point of simulation.candidates) {
    const fc = forecast.byId.get(point.id)
    if (!fc) continue
    point.agenticCost = fc
    if (applyGuard && fc.status === 'forecasted' && point.physicsKnown) {
      const nextCostPressure = excess(fc.predictedMeanUsd, limits.maxSessionCostUsd)
      point.pressure = { ...point.pressure, cost: nextCostPressure }
      const sum = Object.values(point.pressure).reduce((s, n) => s + n, 0)
      const rankItem = rankById.get(point.id)
      point.physicsPenalty = boundedPhysicsPenalty(limits.maxPhysicsPenalty * (1 - Math.exp(-sum)), rankItem?.calibrationDelta ?? 0)
      guardUpdated = true
    }
  }
  return { appliedGuard: guardUpdated }
}
