import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { decide, filterModelsByWhitelist, modelsFor } from '../router.mjs'
import { analyze, isRepairIntent, repairRisk } from '../lib/task-profile.mjs'
import { runProcess } from '../test-support/exec.mjs'

const active = { profile: 'openai', mode: 'active', preset: 'balanced' }
const repair = 'Fix the bug in this repository and keep existing tests passing. ' +
  'NullPointerException in src/cache/Store.java when eviction runs concurrently with get().'

test('clear Chinese requests avoid HOLD while vague requests still need clarification', () => {
  for (const [prompt, type, effort] of [
    ['帮我把这段 JSON 转成 CSV', 'extract', 'low'],
    ['写一个 Python 函数判断字符串是不是回文', 'code', 'high'],
    ['修复 src/auth/jwt.ts 里 token 过期判断少了一个等号导致偶发 401 的 bug', 'code', 'high'],
    ['TCP 和 UDP 的主要区别是什么？', 'knowledge', 'low'],
    ['排查并解决缓存模块在高负载下等待其他线程释放资源时出现的死锁', 'code', 'high'],
    ['修正 lib/worker.rs 的边界条件', 'code', 'high'],
    ['写一封邮件', 'writing', 'low'],
    ['写文案', 'writing', 'low'],
    ['写一个关于 Python 的故事', 'writing', 'low'],
    ['写一篇关于 Python 的技术文章', 'writing', 'low'],
    ['写一份 API 接口简介给新同事看', 'writing', 'low'],
    ['帮我写一个 Python 学习心得帖子发朋友圈', 'writing', 'low'],
    ['不要修复代码，只写一封邮件', 'writing', 'low'],
  ]) {
    const p = analyze(prompt)
    assert.deepEqual([p.taskType.value, p.ambiguity.value, p.hold, p.effort.value],
      [type, 'low', false, effort], prompt)
  }
  for (const format of ['表格', 'JSON', 'CSV', 'Markdown', 'YAML', 'XML']) {
    assert.equal(analyze('转成  ' + format).taskType.value, 'extract')
  }
  for (const question of ['有什么区别', '有何区别', '区别在哪', '为什么会', '原理是什么', '是什么原理', '怎么工作', '如何工作']) {
    const p = analyze('TCP ' + question + '？')
    assert.deepEqual([p.taskType.value, p.hold], ['knowledge', false], question)
  }
  const vague = analyze('帮我看看这个项目')
  assert.deepEqual([vague.ambiguity.value, vague.hold], ['high', true])
})

test('fallback tiers use complete tokens, giving explicit lite variants priority', () => {
  const tiers = {
    flagship: ['gpt-6.3-astra', 'gemini-3.5-pro', 'claude-opus-4-6', 'gpt-5.2', 'gpt-6.9', 'x-sol', 'x-fable', 'gemini-2-pro'],
    pro: ['minimax-m2.5', 'custom-solar', 'gpt-5.20', 'chair'],
    lite: ['gpt-6.3-astra-mini', 'gemini-3.5-pro-flash', 'claude-haiku-4-6', 'x_nano'],
  }
  for (const [tier, ids] of Object.entries(tiers)) {
    const { models } = filterModelsByWhitelist([], ids)
    for (const model of models) {
      assert.equal(model.tier, tier, model.id)
      if (tier === 'flagship') assert.ok(model.caps.coding >= 9.5, model.id)
    }
  }
  const availableModels = ['gpt-6.3-astra', 'gpt-6-luna']
  const { models } = filterModelsByWhitelist(modelsFor('all'), availableModels)
  assert.deepEqual(models.map(m => m.catalogMatch), ['fallback', 'exact'])
  const report = decide('修复并发死锁 bug', { ...active, availableModels })
  assert.equal(report.recommendation.clientModelId, 'gpt-6.3-astra')
})

test('compound exceptions and concurrent execution raise repair risk only for positive intent', () => {
  for (const name of ['NullPointerException', 'IllegalStateException', 'RuntimeException']) {
    assert.deepEqual(repairRisk('Fix the bug causing ' + name, 'low').evidence, ['failure'])
  }
  assert.equal(isRepairIntent(repair), true)
  const report = decide(repair, active)
  assert.equal(report.policy.repair.risk, 'high')
  assert.deepEqual(report.policy.repair.evidence, ['failure', 'system'])
  assert.equal(report.recommendation.tier, 'flagship')
  assert.notEqual(report.recommendation.model, 'gpt-6-luna')
  for (const prompt of ['不要修复并发死锁 bug', '讲解如何修复异常', 'Explain how to fix a RuntimeException',
    'Review this patch for deadlocks', 'Translate: "Fix the bug causing a RuntimeException"']) {
    assert.equal(isRepairIntent(prompt), false, prompt)
    assert.equal(repairRisk(prompt, 'low'), null, prompt)
  }
})

async function cli(...args) {
  // An absent, unique home keeps client discovery and shadow reads away from real host state.
  const home = fileURLToPath(new URL('./empty-' + randomUUID(), import.meta.url))
  const router = fileURLToPath(new URL('../router.mjs', import.meta.url))
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, AMR_FEEDBACK_LOG: home + '/feedback.jsonl' }
  const result = await runProcess(process.execPath, [router, ...args, '--project-dir', home], { env })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('text report shows only aggregate budget fields and the cheaper alternative', async () => {
  const prompt = repair + ' CanaryMarker59 in lib/hidden/CacheCanary.java at lookupCanary().'
  const guard = decide(prompt, active).vnext.budgetGuard
  assert.equal(guard.advisoryOnly, true)
  const alt = guard.lowerCostAlternative
  assert.ok(alt)
  const text = await cli('decide', '--mode', 'shadow', '--profile', 'openai', prompt)
  for (const field of [guard.model, guard.calibrationTier, guard.riskLevel, '$' + guard.predictedP50Usd,
    '$' + guard.predictedMeanUsd, '$' + guard.predictedP90Usd, '$' + guard.budgetLimitUsd,
    (guard.overrunProbability * 100).toFixed(1) + '%', '×' + guard.promptCostMultiplier,
    alt.model, '$' + alt.predictedMeanUsd, (alt.overrunProbability * 100).toFixed(1) + '%']) {
    assert.ok(text.includes(field), field)
  }
  const policy = await cli('policy')
  assert.match(policy, /B7.*实测反馈.*超支.*advisoryOnly.*不改变默认排序/)
  assert.doesNotMatch(text + policy, /Canary|src\/cache|Store\.java|NullPointerException|eviction|lib\/hidden/i)
  assert.doesNotMatch(await cli('decide', '--mode', 'off', prompt), /会话预算/)
})

test('installed-only keeps the supported total and leaves JSON filtered', async () => {
  const result = await cli('clients', '--installed-only')
  assert.match(result, /汇总：支持 15 款，本机检测到 0 款，已接入 0 款。/)
  assert.deepEqual(JSON.parse(await cli('clients', '--installed-only', '--json')), [])
})
