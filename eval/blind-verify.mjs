// One-shot pre-registered 4-pool blind verification harness for rules-v3.4.0 (B7 Hybrid).
// Enforces strict Phase A (freeze all per-instance routing decisions + SHA-256 BEFORE reading outcomes)
// and Phase B (verify SEAL_MANIFEST SHA-256, compute exact DP / stratified permutation, hierarchical Holm,
// 10,000-draw paired repo bootstrap 95% CI, empirical convex hull Pareto frontier, and drop-one-repo stability).

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, POLICY_VERSION } from '../router.mjs'
import { exactRepoPermutation } from './fit-repair.mjs'
import { loadRepairBundle } from '../lib/repair-utility.mjs'

const VAULT_DIR = process.env.AMR_BLIND_VAULT_DIR || ''
const VERIFIED_ISSUES = process.env.AMR_VERIFIED_ISSUES || ''
const MULTI_ISSUES = process.env.AMR_MULTI_ISSUES || ''
if (!VAULT_DIR || !VERIFIED_ISSUES || !MULTI_ISSUES) {
  console.error('Usage: AMR_BLIND_VAULT_DIR=<dir> AMR_VERIFIED_ISSUES=<issues.jsonl> AMR_MULTI_ISSUES=<multi-issues.jsonl> node eval/blind-verify.mjs [out.json]')
  process.exit(2)
}
const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const SEED = 20261215
const BOOTSTRAPS = 10000
const MC_PERMS = 100000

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

function groupBy(arr, fn) {
  const m = new Map()
  for (const item of arr) {
    const k = fn(item)
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(item)
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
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

// Pre-registered 4 blind pools (exact specification from direction1_final_blueprint.md Section 6.1)
const POOLS = [
  {
    poolId: 'pool1_multilingual_claude45',
    tier: 'Tier1_Confirmatory',
    split: 'multilingual',
    unseenTasks: true,
    unseenModels: false,
    expectedEvidenceTier: 'paired_calibrated',
    vnext: { repairUtility: 'paired' },
    models: [
      { id: 'claude-haiku-4-5', manifestGroup: 'multilingual_claude45_local_locked', alias: 'claude-4-5-haiku' },
      { id: 'claude-sonnet-4-5', manifestGroup: 'multilingual_claude45_local_locked', alias: 'claude-4-5-sonnet' },
      { id: 'claude-opus-4-5', manifestGroup: 'multilingual_claude45_local_locked', alias: 'claude-4-5-opus' },
    ],
  },
  {
    poolId: 'pool4a_multilingual_gpt5',
    tier: 'Tier1_Confirmatory_Pool4Sub',
    split: 'multilingual',
    unseenTasks: true,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gpt-5-mini', manifestGroup: 'multilingual_crossfamily', alias: 'gpt-5-mini' },
      { id: 'gpt-5-2-high', manifestGroup: 'multilingual_crossfamily', alias: 'gpt-5.2-high' },
    ],
  },
  {
    poolId: 'pool4b_multilingual_gemini3',
    tier: 'Tier1_Confirmatory_Pool4Sub',
    split: 'multilingual',
    unseenTasks: true,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gemini-3-flash', manifestGroup: 'multilingual_crossfamily', alias: 'gemini-3-flash' },
      { id: 'gemini-3-pro', manifestGroup: 'multilingual_crossfamily', alias: 'gemini-3-pro' },
    ],
  },
  {
    poolId: 'pool4c_multilingual_cross3tier',
    tier: 'Tier1_Confirmatory_Pool4Sub',
    split: 'multilingual',
    unseenTasks: true,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gpt-5-mini', manifestGroup: 'multilingual_crossfamily', alias: 'gpt-5-mini' },
      { id: 'deepseek-3-2', manifestGroup: 'multilingual_crossfamily', alias: 'deepseek-3.2' },
      { id: 'claude-4-6-opus', manifestGroup: 'multilingual_crossfamily', alias: 'claude-4.6-opus' },
    ],
  },
  {
    poolId: 'pool2_verified_gpt5_3tier',
    tier: 'Tier2_Transfer',
    split: 'verified',
    unseenTasks: false,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gpt-5-nano', manifestGroup: 'verified_gpt5_3tier', alias: 'gpt-5-nano' },
      { id: 'gpt-5-mini', manifestGroup: 'verified_gpt5_3tier', alias: 'gpt-5-mini' },
      { id: 'gpt-5', manifestGroup: 'verified_gpt5_3tier', alias: 'gpt-5' },
    ],
  },
  {
    poolId: 'pool3_verified_crossfamily6',
    tier: 'Tier2_Transfer',
    split: 'verified',
    unseenTasks: false,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gpt-5-mini', manifestGroup: 'verified_v2_crossfamily', alias: 'gpt-5-mini' },
      { id: 'deepseek-3-2-high', manifestGroup: 'verified_v2_crossfamily', alias: 'deepseek-3.2' },
      { id: 'gemini-3-flash-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gemini-3-flash' },
      { id: 'gemini-3-pro-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gemini-3-pro' },
      { id: 'gpt-5-2-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gpt-5.2-high' },
      { id: 'claude-4-6-opus', manifestGroup: 'verified_v2_crossfamily', alias: 'claude-4.6-opus' },
    ],
  },
  // Descriptive Tier-2 per-family pairs on Verified (non-confirmatory transparency)
  {
    poolId: 'desc_verified_gpt52_pair',
    tier: 'Descriptive',
    split: 'verified',
    unseenTasks: false,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gpt-5-mini', manifestGroup: 'verified_v2_crossfamily', alias: 'gpt-5-mini' },
      { id: 'gpt-5-2-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gpt-5.2-high' },
    ],
  },
  {
    poolId: 'desc_verified_gemini3_pair',
    tier: 'Descriptive',
    split: 'verified',
    unseenTasks: false,
    unseenModels: true,
    expectedEvidenceTier: 'zero_shot_prior',
    vnext: { zeroShotRepair: true },
    models: [
      { id: 'gemini-3-flash-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gemini-3-flash' },
      { id: 'gemini-3-pro-high', manifestGroup: 'verified_v2_crossfamily', alias: 'gemini-3-pro' },
    ],
  },
]

// Exact upper convex hull of (cost, solved) points evaluated at targetCost
function upperConvexHullAt(points, targetCost) {
  // Keep Pareto-efficient envelope sorted by cost asc
  const sorted = [...points].sort((a, b) => a.cost - b.cost || b.solved - a.solved)
  const hull = []
  for (const pt of sorted) {
    if (hull.length && Math.abs(hull.at(-1).cost - pt.cost) < 1e-9) continue
    while (hull.length >= 2) {
      const p1 = hull[hull.length - 2]
      const p2 = hull[hull.length - 1]
      const cross = (p2.cost - p1.cost) * (pt.solved - p1.solved) - (p2.solved - p1.solved) * (pt.cost - p1.cost)
      if (cross >= 0) hull.pop()
      else break
    }
    hull.push(pt)
  }
  // Ensure monotone non-decreasing solved along hull (if cheapest point has higher solved, keep upper envelope)
  const mono = []
  for (const pt of hull) {
    if (!mono.length || pt.solved > mono.at(-1).solved) mono.push(pt)
  }
  if (!mono.length) return null
  if (targetCost <= mono[0].cost) return mono[0].solved
  if (targetCost >= mono.at(-1).cost) return mono.at(-1).solved
  for (let i = 0; i < mono.length - 1; i++) {
    const a = mono[i], b = mono[i + 1]
    if (targetCost >= a.cost && targetCost <= b.cost) {
      const alpha = (targetCost - a.cost) / Math.max(1e-12, b.cost - a.cost)
      return a.solved + alpha * (b.solved - a.solved)
    }
  }
  return mono.at(-1).solved
}

// Stratified permutation p-value: exact DP if <=3 active models in every repo, else 100,000-draw MC
function stratifiedPermutation(rows, choices, fixedMask, modelCount) {
  const byRepo = groupBy(rows.map((r, i) => ({ r, choice: choices[i], fixed: fixedMask ? fixedMask[i] : false })), x => x.r.repo)
  let maxActive = 0
  for (const [, grp] of byRepo) {
    const used = new Set(grp.filter(x => !x.fixed).map(x => x.choice))
    if (used.size > maxActive) maxActive = used.size
  }
  if (maxActive <= 3) {
    return { method: 'exact_dp', ...exactRepoPermutation(rows, choices, fixedMask, modelCount) }
  }
  const rng = makeRng(SEED)
  let obs = 0, exp = 0
  const repoBlocks = []
  for (const [, grp] of byRepo) {
    const free = []
    for (const it of grp) {
      obs += it.r.y[it.choice]
      if (it.fixed) exp += it.r.y[it.choice]
      else free.push(it)
    }
    if (!free.length) continue
    const n = free.length
    const assigned = free.map(it => it.choice)
    const cnt = Array(modelCount).fill(0)
    for (const c of assigned) cnt[c]++
    for (let m = 0; m < modelCount; m++) exp += (cnt[m] / n) * sum(free, it => it.r.y[m])
    repoBlocks.push({ free, assigned })
  }
  let fixedSol = 0
  for (let i = 0; i < rows.length; i++) if (fixedMask?.[i]) fixedSol += rows[i].y[choices[i]]
  let ge = 0
  for (let b = 0; b < MC_PERMS; b++) {
    let sol = fixedSol
    for (const blk of repoBlocks) {
      const arr = blk.assigned
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
      }
      for (let i = 0; i < blk.free.length; i++) sol += blk.free[i].r.y[arr[i]]
    }
    if (sol >= obs) ge++
  }
  return { method: `mc_${MC_PERMS}`, observed: obs, expected: exp, lift: obs - exp, p: (ge + 1) / (MC_PERMS + 1) }
}

// Global unstratified permutation (exact DP if <=3 active models, else 100k MC)
function globalPermutation(rows, choices, modelCount) {
  const flatRows = rows.map(r => ({ ...r, repo: '__all__' }))
  return stratifiedPermutation(flatRows, choices, null, modelCount)
}

function repoMacroLift(rows, choices, fixedMask, modelCount) {
  const byRepo = groupBy(rows.map((r, i) => ({ r, choice: choices[i], fixed: fixedMask ? fixedMask[i] : false })), x => x.r.repo)
  let sumRateLift = 0, validRepos = 0
  for (const [, grp] of byRepo) {
    const free = grp.filter(x => !x.fixed)
    if (!free.length) continue
    const n = free.length
    const cnt = Array(modelCount).fill(0)
    let obs = 0
    for (const it of free) { cnt[it.choice]++; obs += it.r.y[it.choice] }
    let exp = 0
    for (let m = 0; m < modelCount; m++) exp += (cnt[m] / n) * sum(free, it => it.r.y[m])
    sumRateLift += (obs - exp) / n
    validRepos++
  }
  return validRepos ? sumRateLift / validRepos : 0
}

// 10,000-draw paired repo bootstrap 95% CI
function repoBootstrap(rows, choices, v33Choices, modelCount) {
  const byRepo = groupBy(rows.map((r, i) => ({ r, c: choices[i], v33: v33Choices[i] })), x => x.r.repo).map(x => x[1])
  const rng = makeRng(SEED + 7)
  const dSolV33 = [], dCostV33 = [], dHull = []
  for (let b = 0; b < BOOTSTRAPS; b++) {
    let sol = 0, cost = 0, s33 = 0, c33 = 0
    const fixSol = Array(modelCount).fill(0)
    const fixCost = Array(modelCount).fill(0)
    for (let g = 0; g < byRepo.length; g++) {
      const grp = byRepo[Math.floor(rng() * byRepo.length)]
      for (const it of grp) {
        sol += it.r.y[it.c]; cost += it.r.c[it.c]
        s33 += it.r.y[it.v33]; c33 += it.r.c[it.v33]
        for (let m = 0; m < modelCount; m++) { fixSol[m] += it.r.y[m]; fixCost[m] += it.r.c[m] }
      }
    }
    const pts = Array.from({ length: modelCount }, (_, m) => ({ cost: fixCost[m], solved: fixSol[m] }))
    const hull = upperConvexHullAt(pts, cost)
    dSolV33.push(sol - s33)
    dCostV33.push(cost - c33)
    dHull.push(sol - hull)
  }
  const ci = arr => {
    arr.sort((a, b) => a - b)
    return [round(arr[Math.floor(0.025 * arr.length)], 3), round(arr[Math.floor(0.975 * arr.length)], 3)]
  }
  return { vsV33Solved95CI: ci(dSolV33), vsV33Cost95CI: ci(dCostV33), vsFixedConvexHull95CI: ci(dHull) }
}

// =========================================================================
// PHASE A: FREEZE ALL ROUTING DECISIONS BEFORE READING ANY OUTCOME FILE
// =========================================================================
const bundle = loadRepairBundle()
if (!bundle.valid) throw new Error('Repair bundle failed validation: ' + bundle.reason)

const datasets = {
  verified: loadIssues(VERIFIED_ISSUES),
  multilingual: loadIssues(MULTI_ISSUES),
}

console.log('=== PHASE A: Generating & Freezing All Blind Decisions (0 outcome files read) ===')
const frozenPhaseA = {}
for (const pool of POOLS) {
  const issues = datasets[pool.split]
  const availableModels = pool.models.map(m => m.id)
  const decisions = []
  const offChoices = []
  const v33Choices = []
  const appliedFlags = []
  const tierCounts = {}

  for (const iss of issues) {
    const prompt = PREFIX + iss.statement
    const rep = decide(prompt, { availableModels, profile: 'all', mode: 'active', preset: 'balanced', vnext: pool.vnext })
    const repOff = decide(prompt, { availableModels, profile: 'all', mode: 'off', preset: 'balanced' })
    const repV33 = decide(prompt, { availableModels, profile: 'all', mode: 'active', preset: 'balanced', vnext: { repairUtility: false } })
    const chosenId = rep.recommendation?.model ?? null
    const idx = availableModels.indexOf(chosenId)
    if (idx < 0) throw new Error(`Invalid recommendation ${chosenId} in pool ${pool.poolId}`)
    decisions.push([iss.id, chosenId])
    offChoices.push(availableModels.indexOf(repOff.recommendation?.model))
    v33Choices.push(availableModels.indexOf(repV33.recommendation?.model))
    const applied = Boolean(rep.policy.repairUtility?.applied)
    appliedFlags.push(applied)
    const tKey = applied ? rep.policy.repairUtility.evidenceTier : (rep.policy.repairUtility?.reason ?? 'fallback_v33')
    tierCounts[tKey] = (tierCounts[tKey] || 0) + 1
  }

  const decisionHash = sha256(Buffer.from(JSON.stringify(decisions), 'utf8'))
  const choices = decisions.map(([, id]) => availableModels.indexOf(id))
  frozenPhaseA[pool.poolId] = {
    pool,
    availableModels,
    decisions,
    choices,
    offChoices,
    v33Choices,
    appliedFlags,
    tierCounts,
    decisionHash,
  }
  console.log(`[FROZEN] ${pool.poolId}: n=${issues.length}, applied=${appliedFlags.filter(Boolean).length}, tiers=${JSON.stringify(tierCounts)}, hash=${decisionHash.slice(0, 16)}`)
}

// =========================================================================
// PHASE B: VERIFY SEALED VAULT SHA-256 & SCORE ALL POOLS ONCE
// =========================================================================
console.log('\n=== PHASE B: Verifying SEAL_MANIFEST SHA-256 & Unsealing Outcomes ONCE ===')
const manifest = JSON.parse(readFileSync(join(VAULT_DIR, 'SEAL_MANIFEST.json'), 'utf8'))
const outcomeCache = new Map()

function loadSealedOutcome(group, alias) {
  const cacheKey = `${group}::${alias}`
  if (outcomeCache.has(cacheKey)) return outcomeCache.get(cacheKey)
  const entry = manifest.files.find(f => f.group === group && f.alias === alias)
  if (!entry) throw new Error(`Missing manifest entry: ${cacheKey}`)
  const fullPath = entry.file.startsWith('LOCAL:') ? entry.file.slice(6) : join(VAULT_DIR, entry.file)
  const buf = readFileSync(fullPath)
  const actualSha = sha256(buf)
  if (actualSha !== entry.sha256) {
    throw new Error(`SEAL SHA-256 MISMATCH for ${cacheKey}: expected ${entry.sha256}, got ${actualSha}`)
  }
  const parsed = JSON.parse(buf.toString('utf8'))
  outcomeCache.set(cacheKey, parsed)
  return parsed
}

const results = {}
for (const pool of POOLS) {
  const fa = frozenPhaseA[pool.poolId]
  const issues = datasets[pool.split]
  const M = pool.models.length
  const outcomeMaps = pool.models.map(m => loadSealedOutcome(m.manifestGroup, m.alias))

  const rows = issues.map(iss => {
    const y = outcomeMaps.map(om => {
      const rec = om[iss.id]
      if (!rec || typeof rec.resolved !== 'boolean') throw new Error(`Missing verdict for ${iss.id} in ${pool.poolId}`)
      return rec.resolved ? 1 : 0
    })
    const c = outcomeMaps.map(om => {
      const rec = om[iss.id]
      if (!rec || typeof rec.cost !== 'number' || !Number.isFinite(rec.cost)) throw new Error(`Missing cost for ${iss.id} in ${pool.poolId}`)
      return rec.cost
    })
    return { ...iss, y, c }
  })

  const evalArm = ch => {
    const solved = sum(rows, (r, i) => r.y[ch[i]])
    const cost = sum(rows, (r, i) => r.c[ch[i]])
    const mix = Array(M).fill(0)
    for (const idx of ch) mix[idx]++
    return {
      mix: Object.fromEntries(pool.models.map((m, i) => [m.id, mix[i]])),
      solved,
      rate: round(solved / rows.length, 4),
      cost: round(cost, 4),
      costPerSolve: solved ? round(cost / solved, 4) : null,
    }
  }

  const fixedArms = pool.models.map((m, idx) => ({
    model: m.id,
    ...evalArm(rows.map(() => idx)),
  }))
  const offArm = evalArm(fa.offChoices)
  const v33Arm = evalArm(fa.v33Choices)
  const newArm = evalArm(fa.choices)

  // Upper convex hull of fixed models ONLY (featureless random mix baseline!)
  const fixedHullPts = fixedArms.map(a => ({ cost: a.cost, solved: a.solved }))
  const featurelessHullAtNewCost = upperConvexHullAt(fixedHullPts, newArm.cost)
  const vsFeaturelessHull = newArm.solved - featurelessHullAtNewCost

  // Upper convex hull of ALL pre-registered baseline competitors (fixed + off + v3.3)
  const allBaselinePts = [...fixedHullPts, { cost: offArm.cost, solved: offArm.solved }, { cost: v33Arm.cost, solved: v33Arm.solved }]
  const fullBaselineHullAtNewCost = upperConvexHullAt(allBaselinePts, newArm.cost)
  const vsFullBaselineHull = newArm.solved - fullBaselineHullAtNewCost
  const strictlyDominatedByAnyBaseline = [
    ...fixedArms,
    { model: 'off', ...offArm },
    { model: 'rules-v3.3.0', ...v33Arm },
  ].some(b => b.solved >= newArm.solved && b.cost <= newArm.cost && (b.solved > newArm.solved || b.cost < newArm.cost))

  const fixedMask = fa.appliedFlags.map(applied => !applied)
  const permAll = stratifiedPermutation(rows, fa.choices, null, M)
  const permElig = stratifiedPermutation(rows, fa.choices, fixedMask, M)
  const permGlobal = globalPermutation(rows, fa.choices, M)
  const conservativeP = Math.max(permAll.p, permElig.p)
  const macroLiftAll = repoMacroLift(rows, fa.choices, null, M)
  const macroLiftElig = repoMacroLift(rows, fa.choices, fixedMask, M)

  // Repo-stratified expected cost under same mix (shows cost-avoidance benefit)
  let sameMixExpCost = 0
  for (const [, grp] of groupBy(rows.map((r, i) => ({ r, c: fa.choices[i] })), x => x.r.repo)) {
    const n = grp.length
    const cnt = Array(M).fill(0)
    for (const it of grp) cnt[it.c]++
    for (let m = 0; m < M; m++) sameMixExpCost += (cnt[m] / n) * sum(grp, it => it.r.c[m])
  }

  // Drop-one-major-repo (>= 10 tasks) stability check
  const dropOneStability = []
  let anyDualFlipNegative = false
  for (const [repo, grp] of groupBy(rows, r => r.repo)) {
    if (grp.length < 10) continue
    const keepIdx = []
    rows.forEach((r, i) => { if (r.repo !== repo) keepIdx.push(i) })
    const subRows = keepIdx.map(i => rows[i])
    const subChoices = keepIdx.map(i => fa.choices[i])
    const subSol = sum(subRows, (r, i) => r.y[subChoices[i]])
    const subCost = sum(subRows, (r, i) => r.c[subChoices[i]])
    // Quick repo-stratified expected solves without dropped repo
    let subExp = 0
    for (const [, rg] of groupBy(subRows.map((r, i) => ({ r, c: subChoices[i] })), x => x.r.repo)) {
      const cnt = Array(M).fill(0)
      for (const it of rg) cnt[it.c]++
      for (let m = 0; m < M; m++) subExp += (cnt[m] / rg.length) * sum(rg, it => it.r.y[m])
    }
    const subFixedPts = Array.from({ length: M }, (_, m) => ({
      cost: sum(subRows, r => r.c[m]),
      solved: sum(subRows, r => r.y[m]),
    }))
    const subHullDiff = subSol - upperConvexHullAt(subFixedPts, subCost)
    const subLift = subSol - subExp
    const dualFlip = subLift <= 0 && subHullDiff <= 0
    if (dualFlip) anyDualFlipNegative = true
    dropOneStability.push({ repo, droppedN: grp.length, liftAll: round(subLift, 3), vsFeaturelessHull: round(subHullDiff, 3), dualFlip })
  }

  const bootstrap = repoBootstrap(rows, fa.choices, fa.v33Choices, M)

  results[pool.poolId] = {
    poolId: pool.poolId,
    tier: pool.tier,
    split: pool.split,
    n: rows.length,
    repos: groupBy(rows, r => r.repo).length,
    unseenTasks: pool.unseenTasks,
    unseenModels: pool.unseenModels,
    expectedEvidenceTier: pool.expectedEvidenceTier,
    decisionHash: fa.decisionHash,
    tierCounts: fa.tierCounts,
    fixedArms,
    offArm,
    v33Arm,
    newArm,
    pareto: {
      featurelessHullAtNewCost: round(featurelessHullAtNewCost, 3),
      vsFeaturelessHull: round(vsFeaturelessHull, 3),
      fullBaselineHullAtNewCost: round(fullBaselineHullAtNewCost, 3),
      vsFullBaselineHull: round(vsFullBaselineHull, 3),
      strictlyDominatedByAnyBaseline,
      sameMixExpectedCostUsd: round(sameMixExpCost, 4),
      costSavedVsSameMixUsd: round(sameMixExpCost - newArm.cost, 4),
    },
    permutation: {
      repoAll: { method: permAll.method, observed: permAll.observed, expected: round(permAll.expected, 3), lift: round(permAll.lift, 3), p: round(permAll.p, 6) },
      repoElig: { method: permElig.method, observed: permElig.observed, expected: round(permElig.expected, 3), lift: round(permElig.lift, 3), p: round(permElig.p, 6) },
      global: { method: permGlobal.method, observed: permGlobal.observed, expected: round(permGlobal.expected, 3), lift: round(permGlobal.lift, 3), p: round(permGlobal.p, 6) },
      conservativeP: round(conservativeP, 6),
      macroLiftAll: round(macroLiftAll, 5),
      macroLiftElig: round(macroLiftElig, 5),
    },
    bootstrap10k: bootstrap,
    stability: { majorReposChecked: dropOneStability.length, anyDualFlipNegative, details: dropOneStability },
  }
}

// =========================================================================
// HIERARCHICAL HOLM CORRECTION & VERDICT
// =========================================================================
function holmCheck(items) {
  // items: [{ id, p }] -> sort ascending by p, compare against 0.05 / (m - k)
  const sorted = [...items].sort((a, b) => a.p - b.p)
  const m = sorted.length
  let allPrevPass = true
  return sorted.map((it, idx) => {
    const threshold = 0.05 / (m - idx)
    const pass = allPrevPass && it.p <= threshold
    if (!pass) allPrevPass = false
    return { ...it, rank: idx + 1, threshold: round(threshold, 6), pass }
  })
}

// Pool 4 inner Holm across its 3 pre-registered sub-pools (4a, 4b, 4c)
const pool4SubHolm = holmCheck([
  { id: 'pool4a_multilingual_gpt5', p: results.pool4a_multilingual_gpt5.permutation.conservativeP },
  { id: 'pool4b_multilingual_gemini3', p: results.pool4b_multilingual_gemini3.permutation.conservativeP },
  { id: 'pool4c_multilingual_cross3tier', p: results.pool4c_multilingual_cross3tier.permutation.conservativeP },
])
// Pool 4 combined Holm-adjusted minimum p (Simes/Bonferroni-Holm family p = min_k (m-k+1)*p_(k))
const pool4CombinedP = Math.min(1, ...pool4SubHolm.map((x, i) => x.p * (pool4SubHolm.length - i)))

const tier1Holm = holmCheck([
  { id: 'pool1_multilingual_claude45', p: results.pool1_multilingual_claude45.permutation.conservativeP },
  { id: 'pool4_multilingual_crossfamily_combined', p: round(pool4CombinedP, 6) },
])

const tier2Holm = holmCheck([
  { id: 'pool2_verified_gpt5_3tier', p: results.pool2_verified_gpt5_3tier.permutation.conservativeP },
  { id: 'pool3_verified_crossfamily6', p: results.pool3_verified_crossfamily6.permutation.conservativeP },
])

const report = {
  evaluatedAt: new Date().toISOString(),
  policyVersion: POLICY_VERSION,
  bundleId: bundle.bundleId,
  bundleSha256: bundle.contentSha256,
  manifestPinnedCommit: manifest.pinnedCommitSha,
  seed: SEED,
  bootstraps: BOOTSTRAPS,
  holm: {
    pool4SubPools: pool4SubHolm,
    pool4CombinedFamilyP: round(pool4CombinedP, 6),
    tier1Confirmatory: tier1Holm,
    tier2Transfer: tier2Holm,
    tier1AllPassed: tier1Holm.every(x => x.pass),
    tier2EligibleForConfirmatoryClaim: tier1Holm.every(x => x.pass),
    tier2AllPassed: tier1Holm.every(x => x.pass) && tier2Holm.every(x => x.pass),
  },
  pools: results,
}

const outPath = process.argv[2]
if (outPath) {
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log('\nWrote full blind verification report to:', outPath)
}

// Print concise human-readable summary table
console.log('\n=== BLIND VERIFICATION SUMMARY ===')
for (const p of Object.values(results)) {
  console.log(
    `${p.poolId.padEnd(32)} [${p.tier.slice(0, 12).padEnd(12)}] | ` +
    `New=${p.newArm.solved}/${p.n} ($${p.newArm.cost}) | v3.3=${p.v33Arm.solved} ($${p.v33Arm.cost}) | ` +
    `vsHull=${(p.pareto.vsFeaturelessHull >= 0 ? '+' : '') + p.pareto.vsFeaturelessHull} CI=${JSON.stringify(p.bootstrap10k.vsFixedConvexHull95CI)} | ` +
    `pAll=${p.permutation.repoAll.p} pElig=${p.permutation.repoElig.p} consP=${p.permutation.conservativeP} | ` +
    `savedSameMix=$${p.pareto.costSavedVsSameMixUsd}`
  )
}
console.log('\n=== HOLM SUMMARY ===')
console.log(JSON.stringify(report.holm, null, 2))
