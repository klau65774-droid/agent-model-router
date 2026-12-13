import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  decide,
  filterModelsByWhitelist,
  modelsFor,
  pinModelForSession,
  routeWithLock,
  SessionLockStore,
} from '../router.mjs'
import { normalizeModelKey } from '../lib/session-lock.mjs'

test('normalizeModelKey strips provider prefixes and date suffixes cleanly', () => {
  assert.equal(normalizeModelKey('openai/gpt-6.2-astra-20260301'), 'gpt-6-2-astra')
  assert.equal(normalizeModelKey('anthropic/claude-sonnet-5-5-latest'), 'claude-sonnet-5-5')
  assert.equal(normalizeModelKey('google/gemini-3.1-pro'), 'gemini-3-1-pro')
})

test('filterModelsByWhitelist supports exact, alias, and fallback client models without dropping unknown IDs', () => {
  const all = modelsFor('all')
  const { models, summary } = filterModelsByWhitelist(all, [
    'gpt-6.2-astra',
    'anthropic/claude-sonnet-5-5-20260514',
    'my-custom-codex-internal-v1',
  ])
  assert.equal(models.length, 3)
  assert.equal(summary.exactCount, 1)
  assert.equal(summary.aliasCount, 1)
  assert.equal(summary.fallbackCount, 1)
  assert.equal(models[0].clientModelId, 'gpt-6.2-astra')
  assert.equal(models[0].catalogMatch, 'exact')
  assert.equal(models[1].clientModelId, 'anthropic/claude-sonnet-5-5-20260514')
  assert.equal(models[1].catalogMatch, 'alias')
  assert.equal(models[2].clientModelId, 'my-custom-codex-internal-v1')
  assert.equal(models[2].catalogMatch, 'fallback')
  assert.equal(models[2].provider, 'openai')
})

test('decide strictly restricts routing to availableModels whitelist', () => {
  const report = decide('重构这个 TypeScript 服务并补充单元测试', {
    availableModels: ['openai/gpt-6-luna', 'gemini-3-flash'],
  })
  assert.equal(report.modelProfile, 'client-whitelist')
  assert.ok(['openai/gpt-6-luna', 'gemini-3-flash'].includes(report.recommendation.clientModelId))
  assert.equal(report.policy.whitelist.enforced, true)
  assert.equal(report.policy.whitelist.totalCount, 2)
})

test('hard constraint failures and forced re-evaluation never replace a live session pin', () => {
  const store = new SessionLockStore()
  const whitelist = ['deepseek-v3.2', 'gemini-3.1-pro']

  pinModelForSession(store, {
    sessionId: 'antigravity-s1',
    model: 'deepseek-v3.2',
    effort: 'medium',
    availableModels: whitelist,
  })

  const turn2 = routeWithLock('写一个快速排序并分析复杂度', {
    sessionId: 'antigravity-s1',
    lock: true,
    availableModels: whitelist,
  }, store)
  assert.equal(turn2.recommendation.clientModelId, 'deepseek-v3.2')
  assert.equal(turn2.recommendation.effort, 'medium')
  assert.equal(turn2.lock.status, 'locked')
  assert.equal(turn2.lock.locked, true)

  const turn3 = routeWithLock('分析这段录音和截图里的报错信息', {
    sessionId: 'antigravity-s1',
    lock: true,
    availableModels: whitelist,
    context: { inputTypes: ['image', 'audio'] },
  }, store)
  assert.equal(turn3.recommendation, null)
  assert.equal(turn3.lock.status, 'constraint_conflict')
  assert.equal(turn3.lock.clientModelId, 'deepseek-v3.2')
  assert.equal(turn3.escalationAdvice.recommendedNextModel, 'gemini-3.1-pro')
  assert.match(turn3.lock.brokenReason, /不支持/)

  const turn4 = routeWithLock('顺便整理成 checklist', {
    sessionId: 'antigravity-s1',
    lock: true,
  }, store)
  assert.equal(turn4.recommendation.clientModelId, 'deepseek-v3.2')
  assert.equal(turn4.lock.status, 'locked')

  const turn5 = routeWithLock('翻译这一行标题', {
    sessionId: 'antigravity-s1',
    lock: true,
    forceReRoute: true,
    availableModels: whitelist,
  }, store)
  assert.equal(turn5.lock.status, 'locked')
  assert.equal(turn5.recommendation.clientModelId, 'deepseek-v3.2')
  assert.equal(turn5.escalationAdvice.shouldStartFreshSession, true)
  assert.throws(() => pinModelForSession(store, { sessionId: 'antigravity-s1', model: 'gemini-3.1-pro' }), /already pinned/)
  assert.equal(store.unlock('antigravity-s1'), true)
  assert.equal(store.get('antigravity-s1'), null)
})

test('SessionLockStore persists and reloads locks from file cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amr-lock-test-'))
  const filePath = join(dir, 'locks.json')
  try {
    const s1 = new SessionLockStore(filePath)
    pinModelForSession(s1, { sessionId: 'codex-1', model: 'gpt-6.2-astra', effort: 'high' })
    const s2 = new SessionLockStore(filePath)
    const loaded = s2.get('codex-1')
    assert.equal(loaded.clientModelId, 'gpt-6.2-astra')
    assert.equal(loaded.effort, 'high')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
