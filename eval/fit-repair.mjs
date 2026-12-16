// Offline nested Leave-One-Repo-Out trainer and freezer for models/repair-utility.v1.json.
// Strictly consumes ONLY the 4 pinned Dev Verified 500 files and verifies raw-byte SHA-256 hashes.
// Zero runtime dependencies.

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide } from '../router.mjs'
import { FEATURE_CODE_HASH, FEATURE_NAMES, FEATURE_SCHEMA, extractRepairFeatures } from '../lib/repair-features.mjs'
import { MODEL_META_VERSION, resolveRepairModelMeta } from '../lib/repair-model-meta.mjs'

export const BUNDLE_SCHEMA_VERSION = 1
export const FIXED_TAU = 1 / 3
export const REPO_WEIGHT_CAP = 50
export const STANDARDIZE_CLIP = 3
export const GAIN_RIDGE = 8
export const COST_RIDGE = 2
export const RESID_GAIN_RIDGE = 8
export const RESID_COST_RIDGE = 2
export const PAIRED_BUDGET_RHO = 0.60
export const ZERO_SHOT_ETA = 0.95
export const COST_FLOOR_USD = 0.01

export const DEV_RAW_SHA256 = Object.freeze({
  'issues.jsonl': 'e3a61c9af77badb5c0085362ae6c0414970d55fbeee93e8a5b94840ec8d83293',
  'haiku.json': '4104e3cf041d57048ac22bf1ffc0805b154a064dfcbb1c0666647e4613008533',
  'sonnet.json': 'c7f61049937deafa6327e0d5f17c0baf482751388530530bb9f5d53ce0fbf7cc',
  'opus.json': '398024bbdfe2e5905068258573d7ef4dfea6299859d0ea7eddbdb1868a226cea',
})

const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const MODEL_IDS = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']
const FILE_KEYS = ['haiku', 'sonnet', 'opus']

const sum = (arr, fn = x => x) => arr.reduce((acc, x, i) => acc + fn(x, i), 0)
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
const sha256Buf = buf => createHash('sha256').update(buf).digest('hex')

function groupBy(arr, keyFn) {
  const m = new Map()
  for (const item of arr) {
    const k = keyFn(item)
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(item)
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

function solveLinear(M, rhs) {
  const d = rhs.length
  const B = M.map((r, i) => [...r, rhs[i]])
  for (let col = 0; col < d; col++) {
    let piv = col
    for (let r = col + 1; r < d; r++) {
      if (Math.abs(B[r][col]) > Math.abs(B[piv][col])) piv = r
    }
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

function fitSharedBase(rows, metas) {
  const weights = repoWeights(rows)
  const std = fitStandardizer(rows, weights)
  const Z = rows.map(r => std.transform(r.x))
  const thetas = metas.map(m => m.theta)
  const qRef = metas[0].baseUnitPrice
  const logPriceRatios = metas.map(m => Math.log(m.baseUnitPrice / qRef))

  // Shared pairwise gain head across all ordered model pairs (a < b) — reference-model invariant!
  const Zg = [], yg = [], wg = []
  let dt2Sum = 0, pairCount = 0
  for (let a = 0; a < metas.length; a++) {
    for (let b = a + 1; b < metas.length; b++) {
      dt2Sum += (thetas[b] - thetas[a]) ** 2
      pairCount++
    }
  }
  const meanDt2 = dt2Sum / Math.max(1, pairCount)
  for (let i = 0; i < rows.length; i++) {
    for (let a = 0; a < metas.length; a++) {
      for (let b = a + 1; b < metas.length; b++) {
        const dt = thetas[b] - thetas[a]
        Zg.push(Z[i].map(v => v * dt))
        yg.push(rows[i].y[b] - rows[i].y[a])
        wg.push(weights[i])
      }
    }
  }
  const gainBeta = fitWeightedRidge(Zg, yg, wg, GAIN_RIDGE * meanDt2)

  // Shared sublinear cost head with FIXED phi = 0, tau_0 = 1/3
  const Zc = [], yc = [], wc = []
  for (let i = 0; i < rows.length; i++) {
    for (let m = 0; m < metas.length; m++) {
      Zc.push(Z[i])
      yc.push(Math.log(Math.max(COST_FLOOR_USD, rows[i].c[m])) - FIXED_TAU * logPriceRatios[m])
      wc.push(weights[i])
    }
  }
  const costGamma = fitWeightedRidge(Zc, yc, wc, COST_RIDGE)
  const Wc = sum(wc)
  let smearSum = 0
  for (let n = 0; n < Zc.length; n++) {
    smearSum += wc[n] * Math.exp(yc[n] - dot(Zc[n], costGamma))
  }
  const duanSmear = smearSum / Wc

  const predictBase = (x, evalMetas = metas) => {
    const z = std.transform(x)
    const gVal = dot(z, gainBeta)
    const cScale = duanSmear * Math.exp(dot(z, costGamma))
    const d = evalMetas.map(m => (m.theta - evalMetas[0].theta) * gVal)
    const c = evalMetas.map(m =>
      Math.max(COST_FLOOR_USD, m.repricingFactor * cScale * ((m.baseUnitPrice / qRef) ** FIXED_TAU)),
    )
    return { d, c, gVal, cScale }
  }

  return { std, gainBeta, costGamma, duanSmear, qRef, predictBase }
}

/**
 * Fit the full Hybrid model on `trainRows`:
 *   1. Shared base on full `trainRows`.
 *   2. Paired residuals strictly cross-fitted using inner Leave-One-Repo-Out OOF base predictions
 *      so Stage-2 residuals never overfit Stage-1 in-sample predictions!
 *   3. Antisymmetric gain residuals centered around model mean + linear USD cost residuals.
 *   4. Frozen shadow prices for paired_calibrated (rho=0.60) and zero_shot_prior (eta=0.95).
 */
export function fitHybridModel(trainRows, metas) {
  const base = fitSharedBase(trainRows, metas)
  const weights = repoWeights(trainRows)
  const Z = trainRows.map(r => base.std.transform(r.x))
  const M = metas.length
  const meanTheta = sum(metas, m => m.theta) / M

  // Inner LORO cross-fitting for Stage-2 residual targets
  const oofBaseG = Array(trainRows.length).fill(0)
  const oofBaseC = Array.from({ length: trainRows.length }, () => Array(M).fill(0))
  const innerRepos = [...new Set(trainRows.map(r => r.repo))].sort()
  if (innerRepos.length >= 2) {
    for (const held of innerRepos) {
      const innerTr = trainRows.filter(r => r.repo !== held)
      const innerBase = fitSharedBase(innerTr, metas)
      trainRows.forEach((r, idx) => {
        if (r.repo !== held) return
        const p = innerBase.predictBase(r.x, metas)
        oofBaseG[idx] = p.gVal
        oofBaseC[idx] = p.c
      })
    }
  } else {
    trainRows.forEach((r, idx) => {
      const p = base.predictBase(r.x, metas)
      oofBaseG[idx] = p.gVal
      oofBaseC[idx] = p.c
    })
  }

  const residGain = []
  const residCost = []
  for (let m = 0; m < M; m++) {
    const dtCenter = metas[m].theta - meanTheta
    const eD = trainRows.map((r, i) => {
      const yBar = sum(r.y) / M
      return (r.y[m] - yBar) - dtCenter * oofBaseG[i]
    })
    const eC = trainRows.map((r, i) => r.c[m] - oofBaseC[i][m])
    residGain.push(fitWeightedRidge(Z, eD, weights, RESID_GAIN_RIDGE))
    residCost.push(fitWeightedRidge(Z, eC, weights, RESID_COST_RIDGE))
  }

  const predict = (x, { paired = true, evalMetas = metas } = {}) => {
    const p = base.predictBase(x, evalMetas)
    if (!paired) return { d: p.d, c: p.c }
    const z = base.std.transform(x)
    const delta0 = dot(z, residGain[0])
    const d = evalMetas.map((_, m) => p.d[m] + dot(z, residGain[m]) - delta0)
    const c = evalMetas.map((_, m) => Math.max(COST_FLOOR_USD, p.c[m] + dot(z, residCost[m])))
    return { d, c }
  }

  const pick = (d, c, lam) => {
    let best = 0, bestU = -Infinity
    for (let m = 0; m < d.length; m++) {
      const u = d[m] - lam * (c[m] - c[0])
      if (u > bestU + 1e-12) { bestU = u; best = m }
    }
    return best
  }

  // Paired shadow price: binary search on trainRows for rho = 0.60
  const cH = sum(trainRows, r => r.c[0]) / trainRows.length
  const cO = sum(trainRows, r => r.c[M - 1]) / trainRows.length
  const targetMeanCostUsd = cH + PAIRED_BUDGET_RHO * (cO - cH)
  const trainPreds = trainRows.map(r => predict(r.x, { paired: true }))
  const meanPredCost = lam => sum(trainPreds, p => p.c[pick(p.d, p.c, lam)]) / trainRows.length
  let lambdaPaired = 0
  if (meanPredCost(0) > targetMeanCostUsd) {
    let lo = 0, hi = 4
    if (meanPredCost(hi) > targetMeanCostUsd) {
      throw new Error('Failed to satisfy paired budget target within lambda in [0, 4]')
    }
    for (let it = 0; it < 32; it++) {
      const mid = (lo + hi) / 2
      if (meanPredCost(mid) <= targetMeanCostUsd) hi = mid
      else lo = mid
    }
    lambdaPaired = hi
  }

  // Zero-shot frozen IIA-safe reference slope at neutral task z = [1, 0, ..., 0]
  const refLow = metas[0]
  const refHigh = metas[M - 1]
  const neutralD = (refHigh.theta - refLow.theta) * base.gainBeta[0]
  const neutralCScale = base.duanSmear * Math.exp(base.costGamma[0])
  const neutralC = neutralCScale * (
    ((refHigh.baseUnitPrice / base.qRef) ** FIXED_TAU) -
    ((refLow.baseUnitPrice / base.qRef) ** FIXED_TAU)
  )
  const lambdaZeroShot = ZERO_SHOT_ETA * (neutralD / Math.max(1e-6, neutralC))

  return {
    base,
    residGain,
    residCost,
    lambdaPaired,
    lambdaZeroShot,
    targetMeanCostUsd,
    neutralReference: {
      lowId: refLow.canonicalId,
      highId: refHigh.canonicalId,
      thetaLow: refLow.theta,
      thetaHigh: refHigh.theta,
      qLow: refLow.baseUnitPrice,
      qHigh: refHigh.baseUnitPrice,
      neutralGainSpread: neutralD,
      neutralCostSpreadUsd: neutralC,
    },
    predict,
    pick,
  }
}

/**
 * Exact DP repo-stratified permutation p-value (handles arbitrary M models with fixed-count stratification).
 */
export function exactRepoPermutation(rows, choices, fixedMask = null, modelCount = 3) {
  let totalFixedSolved = 0
  let repoDist = new Map([[0, 1.0]])
  let totalExpected = 0
  let totalObserved = 0

  const byRepo = groupBy(
    rows.map((r, i) => ({ r, choice: choices[i], fixed: fixedMask ? fixedMask[i] : false })),
    x => x.r.repo,
  )

  for (const [, grp] of byRepo) {
    const free = []
    for (const item of grp) {
      totalObserved += item.r.y[item.choice]
      if (item.fixed) {
        totalFixedSolved += item.r.y[item.choice]
        totalExpected += item.r.y[item.choice]
      } else {
        free.push(item)
      }
    }
    if (!free.length) continue
    const n = free.length
    const counts = Array(modelCount).fill(0)
    for (const item of free) counts[item.choice]++
    const ySums = Array.from({ length: modelCount }, (_, m) => sum(free, it => it.r.y[m]))
    totalExpected += sum(counts, (c, m) => c * ySums[m]) / n

    // Active models actually used in this repo (reduces DP dimensionality when M > 3 or some counts == 0)
    const activeModels = []
    for (let m = 0; m < modelCount; m++) if (counts[m] > 0) activeModels.push(m)
    if (activeModels.length <= 1) {
      const onlyM = activeModels[0] ?? 0
      const solvedHere = ySums[onlyM]
      const conv = new Map()
      for (const [k1, p1] of repoDist.entries()) conv.set(k1 + solvedHere, (conv.get(k1 + solvedHere) || 0) + p1)
      repoDist = conv
      continue
    }

    let constSolved = 0
    const diff = []
    for (const item of free) {
      const vals = activeModels.map(m => item.r.y[m])
      if (vals.every(v => v === vals[0])) constSolved += vals[0]
      else diff.push(vals)
    }

    const K = activeModels.length
    const activeCounts = activeModels.map(m => counts[m])
    const zeroKey = Array(K - 1).fill(0).join(',')
    let dp = new Map([[zeroKey, new Map([[constSolved, 1.0]])]])

    for (let r = 0; r < diff.length; r++) {
      const vals = diff[r]
      const rem = n - r
      const next = new Map()
      const addProb = (usedPrefix, k, p) => {
        if (p <= 0) return
        const key = usedPrefix.join(',')
        let inner = next.get(key)
        if (!inner) { inner = new Map(); next.set(key, inner) }
        inner.set(k, (inner.get(k) || 0) + p)
      }
      for (const [key, kMap] of dp.entries()) {
        const used = key.split(',').map(Number)
        const usedLast = r - sum(used)
        for (const [k, prob] of kMap.entries()) {
          for (let j = 0; j < K - 1; j++) {
            const remJ = activeCounts[j] - used[j]
            if (remJ > 0) {
              const nextUsed = used.slice()
              nextUsed[j]++
              addProb(nextUsed, k + vals[j], prob * (remJ / rem))
            }
          }
          const remLast = activeCounts[K - 1] - usedLast
          if (remLast > 0) {
            addProb(used, k + vals[K - 1], prob * (remLast / rem))
          }
        }
      }
      dp = next
    }

    const rDist = new Map()
    for (const kMap of dp.values()) {
      for (const [k, p] of kMap.entries()) rDist.set(k, (rDist.get(k) || 0) + p)
    }
    const conv = new Map()
    for (const [k1, p1] of repoDist.entries()) {
      for (const [k2, p2] of rDist.entries()) {
        conv.set(k1 + k2, (conv.get(k1 + k2) || 0) + p1 * p2)
      }
    }
    repoDist = conv
  }

  const target = totalObserved - totalFixedSolved
  let pVal = 0
  for (const [k, p] of repoDist.entries()) if (k >= target) pVal += p
  return { observed: totalObserved, expected: totalExpected, lift: totalObserved - totalExpected, p: pVal }
}

export function loadVerifiedDev(devDir) {
  const actualHashes = {}
  const readChecked = file => {
    const buf = readFileSync(join(devDir, file))
    const h = sha256Buf(buf)
    if (h !== DEV_RAW_SHA256[file]) {
      throw new Error(`Dev file hash mismatch for ${file}: expected ${DEV_RAW_SHA256[file]}, got ${h}`)
    }
    actualHashes[file] = h
    return buf.toString('utf8').replace(/^\uFEFF/, '').trim()
  }

  const issues = readChecked('issues.jsonl').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const loaded = FILE_KEYS.map(k => JSON.parse(readChecked(`${k}.json`)))
  const baseOpts = { availableModels: MODEL_IDS, profile: 'all', mode: 'active', preset: 'balanced', vnext: { repairUtility: false } }

  const rows = issues.map(({ instance_id: id, problem_statement: s }) => {
    const prompt = PREFIX + s
    const rep = decide(prompt, baseOpts)
    const feat = extractRepairFeatures(prompt)
    const p = rep.profile
    const eligible = !p.hold && !p.needsLongContext && !(p.requirements?.modalities?.length) && feat.ok
    return {
      id,
      repo: id.replace(/-\d+$/, ''),
      prompt,
      x: feat.ok ? feat.values : null,
      eligible,
      baselineChoice: MODEL_IDS.indexOf(rep.recommendation?.model),
      y: loaded.map(obj => (obj[id].resolved ? 1 : 0)),
      c: loaded.map(obj => obj[id].cost),
    }
  }).sort((a, b) => (a.id < b.id ? -1 : 1))

  const metas = MODEL_IDS.map(id => resolveRepairModelMeta({ id, apiModel: id, catalogMatch: 'fallback' }))
  return { rows, metas, actualHashes }
}

export function buildAndValidateBundle(devDir) {
  const { rows, metas, actualHashes } = loadVerifiedDev(devDir)
  const repos = [...new Set(rows.map(r => r.repo))].sort()

  // 12-fold outer LORO verification (both paired_calibrated and zero_shot_prior)
  const oofPairedChoices = Array(rows.length).fill(0)
  const oofZeroChoices = Array(rows.length).fill(0)
  for (const held of repos) {
    const tr = rows.filter(r => r.repo !== held && r.eligible)
    const fitted = fitHybridModel(tr, metas)
    rows.forEach((r, idx) => {
      if (r.repo !== held) return
      if (!r.eligible) {
        oofPairedChoices[idx] = r.baselineChoice
        oofZeroChoices[idx] = r.baselineChoice
        return
      }
      const pPair = fitted.predict(r.x, { paired: true })
      const pZero = fitted.predict(r.x, { paired: false })
      oofPairedChoices[idx] = fitted.pick(pPair.d, pPair.c, fitted.lambdaPaired)
      oofZeroChoices[idx] = fitted.pick(pZero.d, pZero.c, fitted.lambdaZeroShot)
    })
  }

  const fixedMask = rows.map(r => !r.eligible)
  const summarize = choices => {
    const solved = sum(rows, (r, i) => r.y[choices[i]])
    const cost = sum(rows, (r, i) => r.c[choices[i]])
    const cH = sum(rows, r => r.c[0]), cO = sum(rows, r => r.c[2])
    const yH = sum(rows, r => r.y[0]), yO = sum(rows, r => r.y[2])
    const vsSameCostHO = solved - (yH + ((cost - cH) / (cO - cH)) * (yO - yH))
    const pAll = exactRepoPermutation(rows, choices, null, 3)
    const pElig = exactRepoPermutation(rows, choices, fixedMask, 3)
    const mix = [0, 0, 0]
    for (const c of choices) mix[c]++
    return {
      mix,
      solved,
      cost: +cost.toFixed(4),
      vsSameCostHO: +vsSameCostHO.toFixed(4),
      repoAllLift: +pAll.lift.toFixed(4),
      repoAllP: +pAll.p.toFixed(6),
      repoEligLift: +pElig.lift.toFixed(4),
      repoEligP: +pElig.p.toFixed(6),
    }
  }

  const oofSummary = {
    pairedCalibrated: summarize(oofPairedChoices),
    zeroShotPrior: summarize(oofZeroChoices),
    baselineV33: summarize(rows.map(r => r.baselineChoice)),
  }

  // Final full-Dev fit (residuals remain strictly 12-fold inner-LORO cross-fitted!)
  const eligibleRows = rows.filter(r => r.eligible)
  const full = fitHybridModel(eligibleRows, metas)

  const residuals = {}
  metas.forEach((m, idx) => {
    residuals[m.canonicalId] = {
      gainBeta: full.residGain[idx],
      costBeta: full.residCost[idx],
    }
  })

  const payload = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    bundleId: 'repair-utility-v1-b7-hybrid',
    status: 'frozen-for-blind-verification',
    featureSchema: FEATURE_SCHEMA,
    featureNames: FEATURE_NAMES,
    featureCodeHash: FEATURE_CODE_HASH,
    modelMetaVersion: MODEL_META_VERSION,
    trainingProtocol: {
      devDataset: 'SWE-bench_Verified',
      devSamplesTotal: rows.length,
      devSamplesEligible: eligibleRows.length,
      devRepos: repos.length,
      devRawSha256: actualHashes,
      repoWeightCap: REPO_WEIGHT_CAP,
      standardizeClip: STANDARDIZE_CLIP,
      gainRidge: GAIN_RIDGE,
      costRidge: COST_RIDGE,
      residualGainRidge: RESID_GAIN_RIDGE,
      residualCostRidge: RESID_COST_RIDGE,
      fixedPhi: 0,
      fixedTau: FIXED_TAU,
      pairedBudgetRho: PAIRED_BUDGET_RHO,
      zeroShotEta: ZERO_SHOT_ETA,
      costFloorUsd: COST_FLOOR_USD,
      residualCrossFit: 'inner-leave-one-repo-out',
    },
    normalization: {
      clip: STANDARDIZE_CLIP,
      mean: full.base.std.mean,
      std: full.base.std.std,
    },
    sharedBase: {
      fixedPhi: 0,
      fixedTau: FIXED_TAU,
      referenceUnitPriceUsd: full.base.qRef,
      duanSmear: full.base.duanSmear,
      gainBeta: full.base.gainBeta,
      costGamma: full.base.costGamma,
      costFloorUsd: COST_FLOOR_USD,
    },
    zeroShot: {
      eta: ZERO_SHOT_ETA,
      lambdaUsd: full.lambdaZeroShot,
      reference: full.neutralReference,
    },
    pairedProfiles: [
      {
        profileId: 'claude-4.5-mini-swe-agent-v2-high',
        provider: 'anthropic',
        apiProtocol: 'anthropic-messages-adaptive',
        executor: 'mini-swe-agent@2.0.0',
        effort: 'high',
        billingEnv: 'usd-per-issue',
        exactPoolOnly: true,
        modelOrder: metas.map(m => m.canonicalId),
        budgetRho: PAIRED_BUDGET_RHO,
        targetMeanCostUsd: full.targetMeanCostUsd,
        lambdaUsd: full.lambdaPaired,
        residuals,
      },
    ],
    devOofVerification: oofSummary,
  }

  const contentSha256 = sha256Buf(Buffer.from(JSON.stringify(payload), 'utf8'))
  return { bundle: { ...payload, contentSha256 }, oofSummary }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const devDir = args[0]
  const outIdx = args.indexOf('--out')
  const outFile = outIdx >= 0 ? args[outIdx + 1] : null
  if (!devDir) {
    console.error('Usage: node eval/fit-repair.mjs <DEV_VERIFIED_DIR> [--out models/repair-utility.v1.json]')
    process.exit(2)
  }
  const { bundle, oofSummary } = buildAndValidateBundle(devDir)
  console.log(JSON.stringify({ contentSha256: bundle.contentSha256, oofSummary }, null, 2))
  if (outFile) {
    writeFileSync(outFile, JSON.stringify(bundle, null, 2) + '\n', 'utf8')
    console.log('Wrote frozen bundle to:', outFile)
  }
}
