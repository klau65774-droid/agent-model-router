// One-shot pre-registered Direction 4 blind verification harness against 5 strictly unseen
// Multilingual models (glm-5, kimi-k2-5, minimax-2-5, gpt-5-2-codex, gemini-3-5-flash / mini-v2.4.6).
// Phase A freezes all zero-shot predictions & decisionHash BEFORE reading a single byte of sealed costs.
// Phase B verifies SEAL_MANIFEST SHA-256 and evaluates zero-shot ranking, overrun capture,
// repo-stratified permutation Holm tests, out-of-repo Empirical-Bayes calibration (k=5,10,20,30 & full LORO),
// paired 10,000-draw repo-cluster bootstrap 95% CIs, Brier scores, and p90 interval coverage.

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, modelsFor, POLICY_VERSION } from '../router.mjs'
import { buildCalibration } from '../lib/calibration.mjs'
import { forecastAgenticSessionCost, loadSessionCostBundle, normalCdf } from '../lib/session-cost.mjs'

const VAULT_DIR = process.env.AMR_DIR4_VAULT_DIR || ''
const MULTI_ISSUES = process.env.AMR_MULTI_ISSUES || ''
const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const SEED = 20261216
const PERMS = 20000
const BOOTSTRAPS = 10000
const COST_FLOOR = 0.01

// Catalog or realistic synthetic pricing records (priceIn/priceOut/physics strictly from public specs; never from vault!)
const UNSEEN_MODELS = [
  {
    alias: 'glm-5',
    model: {
      id: 'glm-5', name: 'GLM-5', provider: 'glm', tier: 'pro', contextK: 200,
      priceIn: 1.0, priceInCached: 0.2, priceOut: 3.2, speedTps: 70, thinking: 'effort',
      caps: { reasoning: 9.2, coding: 9.2, chinese: 9.5, writing: 9.0, agentic: 9.2 },
      physics: { baseTtftMs: 400, prefillTps: 5000, decodeTps: 70, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 1.0, outputCostPer1M: 3.2 },
    },
  },
  {
    alias: 'kimi-k2-5',
    model: {
      id: 'kimi-k2.5', name: 'Kimi K2.5', provider: 'kimi', tier: 'pro', contextK: 256,
      priceIn: 0.6, priceInCached: 0.15, priceOut: 2.5, speedTps: 75, thinking: 'effort',
      caps: { reasoning: 9.3, coding: 9.3, chinese: 9.6, writing: 9.3, agentic: 9.4 },
      physics: { baseTtftMs: 360, prefillTps: 5500, decodeTps: 75, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 0.6, outputCostPer1M: 2.5 },
    },
  },
  {
    alias: 'minimax-2-5',
    model: {
      id: 'minimax-m2.5', name: 'MiniMax M2.5', provider: 'minimax', tier: 'lite', contextK: 200,
      priceIn: 0.3, priceInCached: 0.06, priceOut: 1.2, speedTps: 85, thinking: 'effort',
      caps: { reasoning: 8.8, coding: 8.9, chinese: 9.2, writing: 9.0, agentic: 8.9 },
      physics: { baseTtftMs: 320, prefillTps: 6000, decodeTps: 85, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 0.3, outputCostPer1M: 1.2 },
    },
  },
  {
    alias: 'gpt-5-2-codex',
    model: {
      id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', provider: 'openai', tier: 'flagship', contextK: 400,
      priceIn: 1.75, priceInCached: 0.175, priceOut: 14.0, speedTps: 65, thinking: 'effort',
      caps: { reasoning: 9.6, coding: 9.7, chinese: 9.0, writing: 9.0, agentic: 9.6 },
      physics: { baseTtftMs: 420, prefillTps: 6500, decodeTps: 65, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 1.75, outputCostPer1M: 14.0 },
    },
  },
  {
    alias: 'gemini-3-5-flash',
    model: {
      id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', provider: 'gemini', tier: 'pro', contextK: 1000,
      priceIn: 0.5, priceInCached: 0.05, priceOut: 3.0, speedTps: 140, thinking: 'effort',
      caps: { reasoning: 9.2, coding: 9.3, chinese: 9.1, writing: 9.0, agentic: 9.3 },
      physics: { baseTtftMs: 280, prefillTps: 9000, decodeTps: 140, contextSweetSpot: 200000, kvDecayAlpha: 0.35, inputCostPer1M: 0.5, outputCostPer1M: 3.0 },
    },
  },
]

const sha256 = buf => createHash('sha256').update(buf).digest('hex')
const sum = (a, fn = x => x) => a.reduce((acc, x, i) => acc + fn(x, i), 0)
const round = (v, d = 4) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(d)))

function makeRng(seed) {
  let x = seed >>> 0
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 0x100000000
  }
}

function loadIssues(filePath) {
  return readFileSync(filePath, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map(l => {
      const { instance_id: id, problem_statement: statement } = JSON.parse(l)
      return { id, repo: id.replace(/-\d+$/, ''), statement }
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

function corr(xs, ys) {
  const n = xs.length
  if (n < 2) return 0
  const mx = sum(xs) / n
  const my = sum(ys) / n
  let num = 0, dx = 0, dy = 0
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my)
    dx += (xs[i] - mx) ** 2
    dy += (ys[i] - my) ** 2
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0
}

function rankArr(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0])
  const r = Array(a.length)
  let i = 0
  while (i < idx.length) {
    let j = i
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++
    const avg = (i + j) / 2
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg
    i = j + 1
  }
  return r
}

function auroc(scores, labels) {
  let pos = 0, neg = 0, wins = 0
  for (let i = 0; i < labels.length; i++) if (labels[i]) pos++; else neg++
  if (!pos || !neg) return null
  for (let i = 0; i < labels.length; i++) {
    if (!labels[i]) continue
    for (let j = 0; j < labels.length; j++) {
      if (labels[j]) continue
      if (scores[i] > scores[j]) wins += 1
      else if (scores[i] === scores[j]) wins += 0.5
    }
  }
  return wins / (pos * neg)
}

function mdape(pred, actual) {
  const errs = pred.map((p, i) => Math.abs(p - actual[i]) / Math.max(1e-6, actual[i])).sort((a, b) => a - b)
  return errs[Math.floor(errs.length / 2)]
}

function rmse(errs) {
  return Math.sqrt(sum(errs, e => e * e) / errs.length)
}

function topKCaptureRatio(scores, actualUsd, frac = 0.2) {
  const n = scores.length
  const k = Math.max(1, Math.round(n * frac))
  const totalUsd = sum(actualUsd)
  const topIdx = scores.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0]).slice(0, k).map(x => x[1])
  const capturedUsd = sum(topIdx, i => actualUsd[i])
  return {
    flaggedCount: k,
    flaggedShare: k / n,
    capturedUsdShare: totalUsd > 0 ? capturedUsd / totalUsd : 0,
    liftOverRandom: totalUsd > 0 ? (capturedUsd / totalUsd) / (k / n) : 1,
  }
}

// Repo-stratified permutation test for positive correlation between predictor score and actual logCost
function repoStratifiedPermTest(rows, scoreFn, seed) {
  const rng = makeRng(seed)
  const byRepo = new Map()
  for (const r of rows) {
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, [])
    byRepo.get(r.repo).push(r)
  }
  const blocks = [...byRepo.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, grp]) => ({
    scores: grp.map(scoreFn),
    ys: grp.map(r => r.actLog),
  }))

  // Centered within-repo covariance statistic: sum_repo sum_i (s_i - mean_s_repo) * (y_i - mean_y_repo)
  let obsStat = 0
  let denomS = 0, denomY = 0
  const centeredBlocks = blocks.map(blk => {
    const ms = sum(blk.scores) / blk.scores.length
    const my = sum(blk.ys) / blk.ys.length
    const cs = blk.scores.map(v => v - ms)
    const cy = blk.ys.map(v => v - my)
    for (let i = 0; i < cs.length; i++) {
      obsStat += cs[i] * cy[i]
      denomS += cs[i] * cs[i]
      denomY += cy[i] * cy[i]
    }
    return { cs, cy }
  })
  const withinRepoR = denomS > 0 && denomY > 0 ? obsStat / Math.sqrt(denomS * denomY) : 0

  let ge = 0
  for (let b = 0; b < PERMS; b++) {
    let stat = 0
    for (const blk of centeredBlocks) {
      const arr = blk.cs
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
      }
      for (let i = 0; i < arr.length; i++) stat += arr[i] * blk.cy[i]
    }
    if (stat >= obsStat - 1e-12) ge++
  }
  return {
    withinRepoR: round(withinRepoR, 4),
    p: round((ge + 1) / (PERMS + 1), 6),
  }
}

// 10,000-draw paired repo-cluster bootstrap 95% CI for diff(A) - diff(B) (negative = A better for RMSE/Brier)
function pairedRepoBootstrapDiff(rows, evalFn, seed) {
  const rng = makeRng(seed)
  const byRepo = new Map()
  for (const r of rows) {
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, [])
    byRepo.get(r.repo).push(r)
  }
  const repoGroups = [...byRepo.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, g]) => g)
  const R = repoGroups.length
  const diffs = new Array(BOOTSTRAPS)
  for (let b = 0; b < BOOTSTRAPS; b++) {
    const sample = []
    for (let k = 0; k < R; k++) sample.push(...repoGroups[Math.floor(rng() * R)])
    diffs[b] = evalFn(sample)
  }
  diffs.sort((a, b) => a - b)
  return [round(diffs[Math.floor(0.025 * BOOTSTRAPS)], 5), round(diffs[Math.ceil(0.975 * BOOTSTRAPS) - 1], 5)]
}

function buildFeedbackCalibration(modelId, sampleRows) {
  const routes = new Map()
  const feedback = new Map()
  for (let i = 0; i < sampleRows.length; i++) {
    const rid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
    routes.set(rid, { routeId: rid, mode: 'recommendation', taskType: 'code', recommendation: { model: modelId } })
    feedback.set(rid, {
      execution: {
        actualModel: modelId,
        outcome: { status: 'unknown' },
        metrics: { costUsd: { kind: 'measured', value: Math.max(COST_FLOOR, sampleRows[i].actUsd) } },
      },
    })
  }
  return buildCalibration({ routes, feedback })
}

function holmAdjust(items) {
  const sorted = [...items].sort((a, b) => a.p - b.p)
  const m = sorted.length
  let passedSoFar = true
  return sorted.map((it, idx) => {
    const threshold = 0.05 / (m - idx)
    const pass = passedSoFar && it.p <= threshold
    if (!pass) passedSoFar = false
    return { alias: it.alias, p: it.p, rank: idx + 1, threshold: round(threshold, 6), pass }
  })
}

function runBlindDir4(outPath) {
  const bundle = loadSessionCostBundle()
  if (!bundle.valid) throw new Error(`Invalid session-cost bundle: ${bundle.reason}`)
  const issues = loadIssues(MULTI_ISSUES)

  console.log('=== PHASE A: Freezing Zero-Shot Direction 4 Forecasts (0 sealed files read) ===')
  const frozenByAlias = new Map()
  for (const spec of UNSEEN_MODELS) {
    const preds = []
    for (const iss of issues) {
      const prompt = PREFIX + iss.statement
      const rep = decide(prompt, {
        models: [spec.model],
        mode: 'active',
        preset: 'balanced',
        context: { inputTypes: ['text'] },
        vnext: { maxSessionCostUsd: 0.50 },
      })
      const cand = rep.vnext?.candidates?.[0] ?? null
      const ac = cand?.agenticCost ?? null
      preds.push({
        id: iss.id,
        repo: iss.repo,
        prompt,
        profile: rep.profile,
        ranking: rep.ranking,
        charLen: iss.statement.length,
        oldPhysUsd: cand?.estimatedSessionCostUsd ?? null,
        eligible: ac?.status === 'forecasted' && Number.isFinite(cand?.estimatedSessionCostUsd),
        deltaShape: ac ? Math.log(ac.promptCostMultiplier) : null,
        multiplier: ac?.promptCostMultiplier ?? null,
        percentile: ac?.promptCostPercentile ?? null,
        uncalP50Usd: ac?.predictedP50Usd ?? null,
        uncalMeanUsd: ac?.predictedMeanUsd ?? null,
        uncalP90Usd: ac?.predictedP90Usd ?? null,
        uncalLogMean: ac?.logMean ?? null,
        uncalLogStd: ac?.logStd ?? null,
      })
    }
    const hashPayload = preds.map(p => [
      p.id, p.oldPhysUsd === null ? null : Number(p.oldPhysUsd.toFixed(6)), p.eligible, p.multiplier, p.uncalP50Usd, p.uncalMeanUsd, p.uncalP90Usd,
    ])
    const decisionHash = sha256(JSON.stringify(hashPayload))
    const eligCount = preds.filter(p => p.eligible).length
    frozenByAlias.set(spec.alias, { spec, preds, decisionHash, eligCount })
    console.log(`[FROZEN] ${spec.alias.padEnd(18)} nIssues=${preds.length}, eligible=${eligCount}, hash=${decisionHash.slice(0, 16)}`)
  }

  console.log('\n=== PHASE B: Verifying SEAL_MANIFEST SHA-256 & Scoring 5 Strictly Unseen Models ONCE ===')
  const manifest = JSON.parse(readFileSync(join(VAULT_DIR, 'SEAL_MANIFEST.json'), 'utf8'))
  const modelReports = {}
  const permItems = []

  for (let mIdx = 0; mIdx < UNSEEN_MODELS.length; mIdx++) {
    const spec = UNSEEN_MODELS[mIdx]
    const entry = manifest.files.find(f => f.alias === spec.alias)
    if (!entry || !entry.file) throw new Error(`Missing manifest entry for ${spec.alias}`)
    const fullPath = join(VAULT_DIR, entry.file)
    const buf = readFileSync(fullPath)
    const actualSha = sha256(buf)
    if (actualSha !== entry.sha256) throw new Error(`SHA-256 mismatch for ${spec.alias}`)
    const rawData = JSON.parse(buf.toString('utf8'))

    const { preds, decisionHash, eligCount } = frozenByAlias.get(spec.alias)
    const rows = []
    for (const p of preds) {
      const rec = rawData[p.id]
      if (!rec || typeof rec.cost !== 'number' || !Number.isFinite(rec.cost)) continue
      if (!p.eligible) continue
      const actUsd = rec.cost
      rows.push({
        ...p,
        actUsd,
        actLog: Math.log(Math.max(COST_FLOOR, actUsd)),
        oldPhysLog: Math.log(Math.max(COST_FLOOR, p.oldPhysUsd)),
        apiCalls: Number(rec.api_calls ?? 0),
      })
    }

    const actUsdArr = rows.map(r => r.actUsd)
    const actLogArr = rows.map(r => r.actLog)
    const oldPhysArr = rows.map(r => r.oldPhysUsd)
    const oldPhysLogArr = rows.map(r => r.oldPhysLog)
    const b7ShapeArr = rows.map(r => r.deltaShape)
    const logCharsArr = rows.map(r => Math.log(Math.max(1, r.charLen)))

    const sortedAct = [...actUsdArr].sort((a, b) => a - b)
    const p50Act = sortedAct[Math.floor(0.50 * sortedAct.length)]
    const p75Act = sortedAct[Math.floor(0.75 * sortedAct.length)]
    const meanAct = sum(actUsdArr) / actUsdArr.length
    const avgCalls = sum(rows, r => r.apiCalls) / rows.length
    const overP50 = actUsdArr.map(v => (v >= p50Act ? 1 : 0))
    const overP75 = actUsdArr.map(v => (v >= p75Act ? 1 : 0))

    // 1. Zero-shot shape ranking & overrun detection
    const permB7 = repoStratifiedPermTest(rows, r => r.deltaShape, SEED + mIdx * 101)
    const permOld = repoStratifiedPermTest(rows, r => r.oldPhysLog, SEED + mIdx * 101 + 1)
    permItems.push({ alias: spec.alias, p: permB7.p })

    const zeroShot = {
      b7LogR: round(corr(b7ShapeArr, actLogArr), 4),
      b7Spearman: round(corr(rankArr(b7ShapeArr), rankArr(actUsdArr)), 4),
      b7WithinRepoR: permB7.withinRepoR,
      b7RepoPermP: permB7.p,
      oldPhysicsLogR: round(corr(oldPhysLogArr, actLogArr), 4),
      oldPhysicsSpearman: round(corr(rankArr(oldPhysArr), rankArr(actUsdArr)), 4),
      oldPhysicsWithinRepoR: permOld.withinRepoR,
      oldPhysicsRepoPermP: permOld.p,
      logCharsLogR: round(corr(logCharsArr, actLogArr), 4),
      b7AurocP50: round(auroc(b7ShapeArr, overP50), 4),
      oldPhysicsAurocP50: round(auroc(oldPhysArr, overP50), 4),
      b7AurocP75: round(auroc(b7ShapeArr, overP75), 4),
      oldPhysicsAurocP75: round(auroc(oldPhysArr, overP75), 4),
      b7Top20Capture: topKCaptureRatio(b7ShapeArr, actUsdArr, 0.20),
      oldPhysicsTop20Capture: topKCaptureRatio(oldPhysArr, actUsdArr, 0.20),
      oldPhysicsLogRmse: round(rmse(rows.map(r => r.actLog - r.oldPhysLog)), 4),
      oldPhysicsMdape: round(mdape(oldPhysArr, actUsdArr), 4),
      uncalPriorLogRmse: round(rmse(rows.map(r => r.actLog - r.uncalLogMean)), 4),
      uncalPriorP90Coverage: round(rows.filter(r => r.actUsd <= r.uncalP90Usd).length / rows.length, 4),
    }

    // 2. Strict Leave-One-Repo-Out Online Empirical-Bayes Calibration (k=5, 10, 20, 30 & full LORO)
    const byRepo = new Map()
    for (const r of rows) {
      if (!byRepo.has(r.repo)) byRepo.set(r.repo, [])
      byRepo.get(r.repo).push(r)
    }
    const repoNames = [...byRepo.keys()].sort()

    // Full LORO EB evaluation (deterministic, 100% out-of-repo feedback!)
    const loroPreds = []
    for (const heldRepo of repoNames) {
      const trainRows = rows.filter(r => r.repo !== heldRepo)
      const testRows = byRepo.get(heldRepo)
      const cal = buildFeedbackCalibration(spec.model.id, trainRows)
      for (const r of testRows) {
        const fc = forecastAgenticSessionCost({
          profile: r.profile,
          prompt: r.prompt,
          context: null,
          ranking: r.ranking,
          modelList: [spec.model],
          calibration: cal,
          limits: { maxSessionCostUsd: p75Act },
        })
        const c = fc.byId.get(spec.model.id)
        const baseMuNoShape = c.logMean - r.deltaShape
        const logP50 = Math.log(Math.max(COST_FLOOR, p50Act))
        const logP75 = Math.log(Math.max(COST_FLOOR, p75Act))
        loroPreds.push({
          repo: r.repo,
          actUsd: r.actUsd,
          actLog: r.actLog,
          oldPhysUsd: r.oldPhysUsd,
          oldPhysLog: r.oldPhysLog,
          ebB7LogMean: c.logMean,
          ebB7LogStd: c.logStd,
          ebB7MeanUsd: c.predictedMeanUsd,
          ebB7P50Usd: c.predictedP50Usd,
          ebB7P90Usd: c.predictedP90Usd,
          ebB7P10Usd: Math.max(COST_FLOOR, Math.exp(c.logMean - 1.2815515655446004 * c.logStd)),
          ebConstLogMean: baseMuNoShape,
          ebConstLogStd: c.logStd,
          ebConstMeanUsd: Math.max(COST_FLOOR, Math.exp(baseMuNoShape + 0.5 * c.logStd * c.logStd)),
          ebConstP90Usd: Math.max(COST_FLOOR, Math.exp(baseMuNoShape + 1.2815515655446004 * c.logStd)),
          overP50: r.actUsd >= p50Act ? 1 : 0,
          overP75: r.actUsd >= p75Act ? 1 : 0,
          pOverP50_ebB7: 1 - normalCdf((logP50 - c.logMean) / c.logStd),
          pOverP50_ebConst: 1 - normalCdf((logP50 - baseMuNoShape) / c.logStd),
          pOverP75_ebB7: 1 - normalCdf((logP75 - c.logMean) / c.logStd),
          pOverP75_ebConst: 1 - normalCdf((logP75 - baseMuNoShape) / c.logStd),
        })
      }
    }

    const ebB7LogRmse = rmse(loroPreds.map(r => r.actLog - r.ebB7LogMean))
    const ebConstLogRmse = rmse(loroPreds.map(r => r.actLog - r.ebConstLogMean))
    const oldLogRmse = rmse(loroPreds.map(r => r.actLog - r.oldPhysLog))
    const brierP75_ebB7 = sum(loroPreds, r => (r.pOverP75_ebB7 - r.overP75) ** 2) / loroPreds.length
    const brierP75_ebConst = sum(loroPreds, r => (r.pOverP75_ebConst - r.overP75) ** 2) / loroPreds.length
    const brierP50_ebB7 = sum(loroPreds, r => (r.pOverP50_ebB7 - r.overP50) ** 2) / loroPreds.length
    const brierP50_ebConst = sum(loroPreds, r => (r.pOverP50_ebConst - r.overP50) ** 2) / loroPreds.length

    const ciRmseVsOld = pairedRepoBootstrapDiff(
      loroPreds,
      s => rmse(s.map(r => r.actLog - r.ebB7LogMean)) - rmse(s.map(r => r.actLog - r.oldPhysLog)),
      SEED + mIdx * 1000 + 10,
    )
    const ciRmseVsConst = pairedRepoBootstrapDiff(
      loroPreds,
      s => rmse(s.map(r => r.actLog - r.ebB7LogMean)) - rmse(s.map(r => r.actLog - r.ebConstLogMean)),
      SEED + mIdx * 1000 + 20,
    )
    const ciBrierP75VsConst = pairedRepoBootstrapDiff(
      loroPreds,
      s => (sum(s, r => (r.pOverP75_ebB7 - r.overP75) ** 2) - sum(s, r => (r.pOverP75_ebConst - r.overP75) ** 2)) / s.length,
      SEED + mIdx * 1000 + 30,
    )

    // Small-sample learning curve: k = 5, 10, 20, 30 out-of-repo feedback entries (deterministic 20 draws per repo)
    const learningCurve = {}
    for (const k of [5, 10, 20, 30]) {
      const rng = makeRng(SEED + mIdx * 10000 + k)
      const draws = 20
      let rmseB7Sum = 0, rmseConstSum = 0, p90CovSum = 0, mdapeSum = 0
      for (let d = 0; d < draws; d++) {
        const errsB7 = [], errsConst = [], predsMean = [], actuals = []
        let p90Hit = 0
        for (const heldRepo of repoNames) {
          const pool = rows.filter(r => r.repo !== heldRepo)
          // Sample k distinct out-of-repo feedback items
          const chosen = []
          const used = new Set()
          while (chosen.length < Math.min(k, pool.length)) {
            const idx = Math.floor(rng() * pool.length)
            if (used.has(idx)) continue
            used.add(idx)
            chosen.push(pool[idx])
          }
          const cal = buildFeedbackCalibration(spec.model.id, chosen)
          for (const r of byRepo.get(heldRepo)) {
            const fc = forecastAgenticSessionCost({
              profile: r.profile, prompt: r.prompt, context: null, ranking: r.ranking,
              modelList: [spec.model], calibration: cal, limits: { maxSessionCostUsd: p75Act },
            })
            const c = fc.byId.get(spec.model.id)
            errsB7.push(r.actLog - c.logMean)
            errsConst.push(r.actLog - (c.logMean - r.deltaShape))
            predsMean.push(c.predictedMeanUsd)
            actuals.push(r.actUsd)
            if (r.actUsd <= c.predictedP90Usd) p90Hit++
          }
        }
        rmseB7Sum += rmse(errsB7)
        rmseConstSum += rmse(errsConst)
        p90CovSum += p90Hit / actuals.length
        mdapeSum += mdape(predsMean, actuals)
      }
      learningCurve[`k${k}`] = {
        ebB7LogRmse: round(rmseB7Sum / draws, 4),
        ebConstLogRmse: round(rmseConstSum / draws, 4),
        deltaVsConst: round((rmseB7Sum - rmseConstSum) / draws, 4),
        ebB7Mdape: round(mdapeSum / draws, 4),
        p90Coverage: round(p90CovSum / draws, 4),
      }
    }

    const ebLoro = {
      oldPhysicsLogRmse: round(oldLogRmse, 4),
      ebConstLogRmse: round(ebConstLogRmse, 4),
      ebB7LogRmse: round(ebB7LogRmse, 4),
      deltaRmseVsOld: round(ebB7LogRmse - oldLogRmse, 4),
      deltaRmseVsOld95CI: ciRmseVsOld,
      deltaRmseVsConst: round(ebB7LogRmse - ebConstLogRmse, 4),
      deltaRmseVsConst95CI: ciRmseVsConst,
      ebB7Mdape: round(mdape(loroPreds.map(r => r.ebB7MeanUsd), loroPreds.map(r => r.actUsd)), 4),
      ebConstMdape: round(mdape(loroPreds.map(r => r.ebConstMeanUsd), loroPreds.map(r => r.actUsd)), 4),
      brierP50_ebConst: round(brierP50_ebConst, 5),
      brierP50_ebB7: round(brierP50_ebB7, 5),
      brierP75_ebConst: round(brierP75_ebConst, 5),
      brierP75_ebB7: round(brierP75_ebB7, 5),
      deltaBrierP75VsConst95CI: ciBrierP75VsConst,
      p90Coverage: round(loroPreds.filter(r => r.actUsd <= r.ebB7P90Usd).length / loroPreds.length, 4),
      cov80: round(loroPreds.filter(r => r.actUsd >= r.ebB7P10Usd && r.actUsd <= r.ebB7P90Usd).length / loroPreds.length, 4),
      learningCurve,
    }

    modelReports[spec.alias] = {
      alias: spec.alias,
      modelId: spec.model.id,
      harnessDir: entry.dir,
      manifestSha256: entry.sha256,
      decisionHash,
      nEvaluated: rows.length,
      repos: repoNames.length,
      groundTruth: {
        meanUsd: round(meanAct, 4),
        p50Usd: round(p50Act, 4),
        p75Usd: round(p75Act, 4),
        avgCalls: round(avgCalls, 1),
      },
      zeroShot,
      ebLoro,
    }
  }

  const holmShapeRanking = holmAdjust(permItems)
  const report = {
    evaluatedAt: new Date().toISOString(),
    policyVersion: POLICY_VERSION,
    bundleId: bundle.bundleId,
    bundleSha256: bundle.contentSha256,
    manifestPinnedCommit: manifest.pinnedCommitSha,
    seed: SEED,
    permutations: PERMS,
    bootstraps: BOOTSTRAPS,
    holmShapeRanking,
    summaryGates: {
      shapeHolmPassedCount: holmShapeRanking.filter(x => x.pass).length,
      shapeHolmTotal: holmShapeRanking.length,
      allBeatOldPhysicsLogRmseCI: Object.values(modelReports).every(m => m.ebLoro.deltaRmseVsOld95CI[1] < 0),
      beatEbConstLogRmseCount: Object.values(modelReports).filter(m => m.ebLoro.deltaRmseVsConst < 0).length,
      beatEbConstLogRmseSignificantCount: Object.values(modelReports).filter(m => m.ebLoro.deltaRmseVsConst95CI[1] < 0).length,
      beatEbConstBrierP75Count: Object.values(modelReports).filter(m => m.ebLoro.brierP75_ebB7 < m.ebLoro.brierP75_ebConst).length,
      p90CoverageWellCalibratedCount: Object.values(modelReports).filter(m => m.ebLoro.p90Coverage >= 0.82 && m.ebLoro.p90Coverage <= 0.96).length,
    },
    models: modelReports,
  }

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log('\nWrote Direction 4 blind verification report to:', outPath)
  }

  console.log('\n=== DIRECTION 4 BLIND VERIFICATION SUMMARY (5 STRICTLY UNSEEN MODELS) ===')
  for (const m of Object.values(modelReports)) {
    console.log(
      `${m.alias.padEnd(18)} n=${m.nEvaluated} (mean=$${m.groundTruth.meanUsd}, calls=${m.groundTruth.avgCalls}) | ` +
      `B7 r=${m.zeroShot.b7LogR} (withinRepo=${m.zeroShot.b7WithinRepoR}, p=${m.zeroShot.b7RepoPermP}) vs old r=${m.zeroShot.oldPhysicsLogR} | ` +
      `AUROC75: B7=${m.zeroShot.b7AurocP75} vs old=${m.zeroShot.oldPhysicsAurocP75} | ` +
      `EB+B7 logRMSE=${m.ebLoro.ebB7LogRmse} vs Const=${m.ebLoro.ebConstLogRmse} (CI=${JSON.stringify(m.ebLoro.deltaRmseVsConst95CI)}) vs Old=${m.ebLoro.oldPhysicsLogRmse} | ` +
      `p90Cov=${(m.ebLoro.p90Coverage * 100).toFixed(1)}% (k20=${(m.ebLoro.learningCurve.k20.p90Coverage * 100).toFixed(1)}%)`
    )
  }
  console.log('\n=== HOLM SUMMARY (B7 SHAPE WITHIN-REPO PERMUTATION) ===')
  console.log(JSON.stringify(holmShapeRanking, null, 2))
  console.log('\n=== GATE SUMMARY ===')
  console.log(JSON.stringify(report.summaryGates, null, 2))
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!VAULT_DIR || !MULTI_ISSUES) {
    console.error('Usage: AMR_DIR4_VAULT_DIR=<dir> AMR_MULTI_ISSUES=<multi-issues.jsonl> node eval/blind-verify-dir4.mjs [out.json]')
    process.exit(2)
  }
  const out = process.argv[2] || null
  runBlindDir4(out)
}
