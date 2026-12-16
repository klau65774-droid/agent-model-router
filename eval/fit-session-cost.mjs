// Offline 12-fold Leave-One-Repo-Out fitter and freezer for models/session-cost.v1.json (Direction 4).
// Strictly consumes ONLY the 4 pinned Dev SWE-bench Verified 500 files with raw-byte SHA-256 verification.
// Zero external runtime dependencies.

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FEATURE_CODE_HASH, FEATURE_NAMES, FEATURE_SCHEMA, extractRepairFeatures } from '../lib/repair-features.mjs'
import { MODEL_META_VERSION, resolveRepairModelMeta } from '../lib/repair-model-meta.mjs'
import { DEV_RAW_SHA256, FIXED_TAU, REPO_WEIGHT_CAP, STANDARDIZE_CLIP, COST_FLOOR_USD } from './fit-repair.mjs'
import { analyze } from '../router.mjs'
import { physicsOptions, simulateSession, trajectory } from '../lib/physics-sim.mjs'
import { DEFAULT_COST_PRIOR_STRENGTH, DEFAULT_MIN_COST_SAMPLES } from '../lib/calibration.mjs'

export const SESSION_COST_SCHEMA_VERSION = 1
export const SESSION_COST_RIDGE = 0.25
export const UNCALIBRATED_CROSS_FAMILY_SIGMA = 0.65
const Z_P90 = 1.2815515655446004

const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const MODEL_IDS = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']
const FILE_KEYS = ['haiku', 'sonnet', 'opus']

const DEV_PHYSICS_MODELS = [
  { id: 'claude-haiku-4-5', tier: 'lite', priceIn: 1, priceInCached: 0.1, priceOut: 5, contextK: 200, physics: { baseTtftMs: 250, prefillTps: 8000, decodeTps: 110, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 1, outputCostPer1M: 5 } },
  { id: 'claude-sonnet-4-5', tier: 'pro', priceIn: 3, priceInCached: 0.3, priceOut: 15, contextK: 200, physics: { baseTtftMs: 380, prefillTps: 6000, decodeTps: 75, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 3, outputCostPer1M: 15 } },
  { id: 'claude-opus-4-5', tier: 'flagship', priceIn: 5, priceInCached: 0.5, priceOut: 25, contextK: 200, physics: { baseTtftMs: 480, prefillTps: 5000, decodeTps: 55, contextSweetSpot: 128000, kvDecayAlpha: 0.35, inputCostPer1M: 5, outputCostPer1M: 25 } },
]

const sum = (arr, fn = x => x) => arr.reduce((acc, x, i) => acc + fn(x, i), 0)
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
const round = (v, d = 6) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(d)))
const sha256Buf = buf => createHash('sha256').update(buf).digest('hex')

function normalCdf(z) {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0
  if (z < -8) return 0
  if (z > 8) return 1
  const sign = z < 0 ? -1 : 1
  const x = Math.abs(z) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
  const erfcApprox = poly * Math.exp(-x * x)
  return 0.5 * (1 + sign * (1 - erfcApprox))
}

function solveLinear(M, rhs) {
  const d = rhs.length
  const B = M.map((r, i) => [...r, rhs[i]])
  for (let col = 0; col < d; col++) {
    let piv = col
    for (let r = col + 1; r < d; r++) if (Math.abs(B[r][col]) > Math.abs(B[piv][col])) piv = r
    ;[B[col], B[piv]] = [B[piv], B[col]]
    const div = B[col][col]
    if (!Number.isFinite(div) || Math.abs(div) < 1e-12) throw new Error('Singular normal matrix')
    for (let j = col; j <= d; j++) B[col][j] /= div
    for (let r = 0; r < d; r++) {
      if (r === col) continue
      const fac = B[r][col]
      for (let j = col; j <= d; j++) B[r][j] -= fac * B[col][j]
    }
  }
  return B.map(r => r[d])
}

function repoWeights(rows, cap = REPO_WEIGHT_CAP) {
  const counts = new Map()
  for (const r of rows) counts.set(r.repo, (counts.get(r.repo) || 0) + 1)
  return rows.map(r => Math.min(1, cap / counts.get(r.repo)))
}

function fitStandardizer(rows, weights) {
  const W = sum(weights)
  const d = FEATURE_NAMES.length
  const mean = Array(d).fill(0)
  const std = Array(d).fill(1)
  for (let j = 0; j < d; j++) {
    const mu = sum(rows, (r, i) => weights[i] * r.x[j]) / W
    const v = sum(rows, (r, i) => weights[i] * (r.x[j] - mu) ** 2) / W
    mean[j] = mu
    std[j] = Math.max(1e-6, Math.sqrt(v))
  }
  const transform = x => [
    1,
    ...x.map((v, j) => Math.max(-STANDARDIZE_CLIP, Math.min(STANDARDIZE_CLIP, (v - mean[j]) / std[j]))),
  ]
  return { mean, std, transform }
}

function fitWeightedRidge(Z, y, weights, reg) {
  const W = sum(weights)
  const d = Z[0].length
  const XtX = Array.from({ length: d }, (_, i) =>
    Array.from({ length: d }, (_, j) => {
      let s = i === j && i > 0 ? reg : 0
      for (let n = 0; n < Z.length; n++) s += (weights[n] / W) * Z[n][i] * Z[n][j]
      return s
    }),
  )
  const Xty = Array.from({ length: d }, (_, i) => {
    let s = 0
    for (let n = 0; n < Z.length; n++) s += (weights[n] / W) * Z[n][i] * y[n]
    return s
  })
  return solveLinear(XtX, Xty)
}

function fitCostFold(trainRows, metas) {
  const weights = repoWeights(trainRows)
  const std = fitStandardizer(trainRows, weights)
  const Z = trainRows.map(r => std.transform(r.x))
  const qRef = metas[0].baseUnitPrice
  const logPriceRatios = metas.map(m => Math.log(m.baseUnitPrice / qRef))

  const Xc = [], yc = [], wc = []
  for (let i = 0; i < trainRows.length; i++) {
    for (let m = 0; m < 3; m++) {
      Xc.push(Z[i])
      yc.push(Math.log(Math.max(COST_FLOOR_USD, trainRows[i].cost[m])) - FIXED_TAU * logPriceRatios[m])
      wc.push(weights[i])
    }
  }
  const costGamma = fitWeightedRidge(Xc, yc, wc, SESSION_COST_RIDGE)

  const W = sum(weights)
  const pairedBias = [0, 1, 2].map(m => {
    let num = 0
    for (let i = 0; i < trainRows.length; i++) {
      const baseLog = dot(costGamma, Z[i]) + FIXED_TAU * logPriceRatios[m]
      num += weights[i] * (Math.log(Math.max(COST_FLOOR_USD, trainRows[i].cost[m])) - baseLog)
    }
    return num / W
  })

  // Duan smearing factor on training residuals
  let smearNum = 0, smearDen = 0
  for (let i = 0; i < trainRows.length; i++) {
    for (let m = 0; m < 3; m++) {
      const predLog = dot(costGamma, Z[i]) + FIXED_TAU * logPriceRatios[m]
      const res = Math.log(Math.max(COST_FLOOR_USD, trainRows[i].cost[m])) - predLog
      smearNum += weights[i] * Math.exp(res)
      smearDen += weights[i]
    }
  }
  const duanSmear = smearNum / smearDen
  const shapeVals = Z.map(z => dot(costGamma.slice(1), z.slice(1)))
  const shapeMean = sum(shapeVals, (v, i) => weights[i] * v) / W
  const shapeStd = Math.sqrt(Math.max(1e-8, sum(shapeVals, (v, i) => weights[i] * (v - shapeMean) ** 2) / W))

  return { std, costGamma, pairedBias, duanSmear, shapeStd, qRef, logPriceRatios }
}

function corr(xs, ys) {
  const n = xs.length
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
  for (let i = 0; i < idx.length; i++) r[idx[i][1]] = i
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

export function loadVerifiedDevRows(devDir) {
  const files = ['issues.jsonl', 'haiku.json', 'sonnet.json', 'opus.json']
  const raw = {}
  for (const name of files) {
    const buf = readFileSync(join(devDir, name))
    const actualSha = sha256Buf(buf)
    if (actualSha !== DEV_RAW_SHA256[name]) {
      throw new Error(`Dev SHA-256 mismatch for ${name}: expected ${DEV_RAW_SHA256[name]}, got ${actualSha}`)
    }
    raw[name] = buf.toString('utf8').replace(/^\uFEFF/, '')
  }

  const issues = raw['issues.jsonl'].trim().split(/\r?\n/).filter(Boolean).map(line => {
    const { instance_id: id, problem_statement: statement } = JSON.parse(line)
    return { id, repo: id.replace(/-\d+$/, ''), statement }
  })
  const maps = FILE_KEYS.map(k => JSON.parse(raw[`${k}.json`]))

  const rows = []
  for (const iss of issues) {
    const prompt = PREFIX + iss.statement
    const f = extractRepairFeatures(prompt)
    if (!f.ok) continue
    const prof = analyze(prompt)
    const plan = trajectory(prof, prompt, physicsOptions())
    const oldPhysUsd = DEV_PHYSICS_MODELS.map(m => simulateSession(m, plan).estimatedSessionCostUsd)
    rows.push({
      id: iss.id,
      repo: iss.repo,
      x: f.values,
      cost: maps.map(m => Number(m[iss.id].cost)),
      oldPhysUsd,
    })
  }
  return { totalIssues: issues.length, rows }
}

export function fitAndBuildSessionCostBundle(devDir) {
  const { totalIssues, rows } = loadVerifiedDevRows(devDir)
  const metas = MODEL_IDS.map(id => resolveRepairModelMeta({ id, apiModel: id, catalogMatch: 'fallback' }))
  const repos = [...new Set(rows.map(r => r.repo))].sort()

  // Strict 12-fold outer Leave-One-Repo-Out cross-validation
  const oof = {
    pairedErr: [],
    sharedErr: [],
    constErr: [],
    oldPhysErr: [],
    shape: [],
    perModel: [0, 1, 2].map(() => ({ actUsd: [], actLog: [], pairedLog: [], sharedLog: [], constLog: [], oldPhysUsd: [], oldPhysLog: [], shape: [] })),
  }

  for (const held of repos) {
    const tr = rows.filter(r => r.repo !== held)
    const te = rows.filter(r => r.repo === held)
    const fold = fitCostFold(tr, metas)
    const rw = repoWeights(tr)
    const W = sum(rw)
    const constMu = [0, 1, 2].map(m => sum(tr, (r, i) => rw[i] * Math.log(Math.max(COST_FLOOR_USD, r.cost[m]))) / W)

    for (const r of te) {
      const z = fold.std.transform(r.x)
      const sh = dot(fold.costGamma.slice(1), z.slice(1))
      oof.shape.push(sh)
      for (let m = 0; m < 3; m++) {
        const actUsd = r.cost[m]
        const actLog = Math.log(Math.max(COST_FLOOR_USD, actUsd))
        const sharedLog = fold.costGamma[0] + sh + FIXED_TAU * fold.logPriceRatios[m]
        const pairedLog = sharedLog + fold.pairedBias[m]
        const oldLog = Math.log(Math.max(COST_FLOOR_USD, r.oldPhysUsd[m]))
        oof.sharedErr.push(actLog - sharedLog)
        oof.pairedErr.push(actLog - pairedLog)
        oof.constErr.push(actLog - constMu[m])
        oof.oldPhysErr.push(actLog - oldLog)
        const pm = oof.perModel[m]
        pm.actUsd.push(actUsd)
        pm.actLog.push(actLog)
        pm.pairedLog.push(pairedLog)
        pm.sharedLog.push(sharedLog)
        pm.constLog.push(constMu[m])
        pm.oldPhysUsd.push(r.oldPhysUsd[m])
        pm.oldPhysLog.push(oldLog)
        pm.shape.push(sh)
      }
    }
  }

  const rmse = arr => Math.sqrt(sum(arr, x => x * x) / arr.length)
  const pairedLogStd = rmse(oof.pairedErr)
  const sharedLogStd = rmse(oof.sharedErr)
  const uncalibratedLogStd = Math.sqrt(sharedLogStd ** 2 + UNCALIBRATED_CROSS_FAMILY_SIGMA ** 2)
  const oofShapeStd = Math.sqrt(sum(oof.shape, x => x * x) / oof.shape.length)

  // Compute Dev OOF benchmark summary per model
  const devOofPerModel = {}
  for (let m = 0; m < 3; m++) {
    const pm = oof.perModel[m]
    const sorted = [...pm.actUsd].sort((a, b) => a - b)
    const p75 = sorted[Math.floor(0.75 * sorted.length)]
    const overP75 = pm.actUsd.map(v => (v >= p75 ? 1 : 0))
    const logB = Math.log(Math.max(COST_FLOOR_USD, p75))
    const pPairedOver = pm.pairedLog.map(mu => 1 - normalCdf((logB - mu) / pairedLogStd))
    const pConstOver = pm.constLog.map(mu => 1 - normalCdf((logB - mu) / rmse(pm.actLog.map((y, i) => y - pm.constLog[i]))))
    const brier = probs => sum(probs, (p, i) => (p - overP75[i]) ** 2) / probs.length
    const pairedMeanUsd = pm.pairedLog.map(mu => Math.exp(mu + 0.5 * pairedLogStd * pairedLogStd))
    const pairedP90Usd = pm.pairedLog.map(mu => Math.exp(mu + Z_P90 * pairedLogStd))
    devOofPerModel[MODEL_IDS[m]] = {
      n: pm.actUsd.length,
      p75Usd: round(p75, 4),
      oldPhysicsLogRmse: round(rmse(pm.actLog.map((y, i) => y - pm.oldPhysLog[i])), 4),
      constOnlyLogRmse: round(rmse(pm.actLog.map((y, i) => y - pm.constLog[i])), 4),
      b7PairedLogRmse: round(rmse(pm.actLog.map((y, i) => y - pm.pairedLog[i])), 4),
      oldPhysicsMdape: round(mdape(pm.oldPhysUsd, pm.actUsd), 4),
      b7PairedMdape: round(mdape(pairedMeanUsd, pm.actUsd), 4),
      oldPhysicsLogR: round(corr(pm.oldPhysLog, pm.actLog), 4),
      b7ShapeLogR: round(corr(pm.shape, pm.actLog), 4),
      b7ShapeSpearman: round(corr(rankArr(pm.shape), rankArr(pm.actUsd)), 4),
      oldPhysicsAurocP75: round(auroc(pm.oldPhysUsd, overP75), 4),
      b7ShapeAurocP75: round(auroc(pm.shape, overP75), 4),
      constBrierP75: round(brier(pConstOver), 4),
      b7PairedBrierP75: round(brier(pPairedOver), 4),
      p90Coverage: round(pm.actUsd.filter((v, i) => v <= pairedP90Usd[i]).length / pm.actUsd.length, 4),
    }
  }

  // Fit final frozen Dev bundle on all eligible Dev rows
  const full = fitCostFold(rows, metas)
  const payload = {
    schemaVersion: SESSION_COST_SCHEMA_VERSION,
    bundleId: 'session-cost-v1-b7-lognormal',
    status: 'frozen-for-dir4-blind-verification',
    featureSchema: FEATURE_SCHEMA,
    featureNames: [...FEATURE_NAMES],
    featureCodeHash: FEATURE_CODE_HASH,
    modelMetaVersion: MODEL_META_VERSION,
    trainingProtocol: {
      devDataset: 'SWE-bench_Verified',
      devSamplesTotal: totalIssues,
      devSamplesEligible: rows.length,
      devRepos: repos.length,
      devRawSha256: { ...DEV_RAW_SHA256 },
      repoWeightCap: REPO_WEIGHT_CAP,
      standardizeClip: STANDARDIZE_CLIP,
      costRidge: SESSION_COST_RIDGE,
      fixedTau: FIXED_TAU,
      costFloorUsd: COST_FLOOR_USD,
    },
    normalization: {
      clip: STANDARDIZE_CLIP,
      mean: full.std.mean,
      std: full.std.std,
    },
    shapeModel: {
      fixedTau: FIXED_TAU,
      referenceUnitPriceUsd: full.qRef,
      costGamma: full.costGamma,
      duanSmear: full.duanSmear,
      shapeStd: oofShapeStd,
      costFloorUsd: COST_FLOOR_USD,
    },
    uncertainty: {
      pairedLogStd,
      sharedLogStd,
      uncalibratedLogStd,
      uncalibratedCrossFamilySigma: UNCALIBRATED_CROSS_FAMILY_SIGMA,
      p90ZScore: Z_P90,
      minLogStd: 0.25,
      maxLogStd: 1.50,
    },
    empiricalBayes: {
      minSamples: DEFAULT_MIN_COST_SAMPLES,
      priorStrength: DEFAULT_COST_PRIOR_STRENGTH,
    },
    pairedProfiles: [
      {
        profileId: 'claude-4.5-mini-swe-agent-v2-high',
        provider: 'anthropic',
        apiProtocol: 'anthropic-messages-adaptive',
        executor: 'mini-swe-agent@2.0.0',
        effort: 'high',
        billingEnv: 'usd-per-issue',
        interceptResiduals: Object.fromEntries(MODEL_IDS.map((id, idx) => [id, full.pairedBias[idx]])),
      },
    ],
    devOofVerification: {
      pooledOldPhysicsLogRmse: round(rmse(oof.oldPhysErr), 4),
      pooledConstOnlyLogRmse: round(rmse(oof.constErr), 4),
      pooledSharedLogRmse: round(sharedLogStd, 4),
      pooledPairedLogRmse: round(pairedLogStd, 4),
      pooledP90Coverage: round(oof.pairedErr.filter(e => e <= Z_P90 * pairedLogStd).length / oof.pairedErr.length, 4),
      pooledCov80: round(oof.pairedErr.filter(e => Math.abs(e) <= Z_P90 * pairedLogStd).length / oof.pairedErr.length, 4),
      perModel: devOofPerModel,
    },
  }

  const contentSha256 = sha256Buf(Buffer.from(JSON.stringify(payload), 'utf8'))
  return { ...payload, contentSha256 }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const devDir = process.argv[2]
  if (!devDir) {
    console.error('Usage: node eval/fit-session-cost.mjs <DEV_VERIFIED_DIR> [models/session-cost.v1.json]')
    process.exit(2)
  }
  const outPath = process.argv[3] || fileURLToPath(new URL('../models/session-cost.v1.json', import.meta.url))
  const bundle = fitAndBuildSessionCostBundle(devDir)
  writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8')
  console.log('Wrote frozen Direction 4 bundle:', outPath)
  console.log('contentSha256:', bundle.contentSha256)
  console.log('Dev 12-fold LORO OOF summary:', JSON.stringify(bundle.devOofVerification, null, 2))
}
