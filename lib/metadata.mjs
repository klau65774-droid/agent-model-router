// Only protocol identifiers and bounded display labels may leave a host.
// Arbitrary config objects, free-form notes and clientInfo are not protocol IDs.
import { userInfo } from 'node:os'

let account
try { account = userInfo().username.toLowerCase() } catch { /* unavailable in some containers */ }
const sensitive = /(?:^|[^\p{L}\p{N}])(?:secret|password|passwd|credential|bearer|api[-_]?key|access[-_]?token|private[-_]?key|sk-[a-z0-9]{8,})(?:$|[^\p{L}\p{N}])/iu
const sourceName = /\.(?:[mc]?[jt]sx?|py|go|rs|java|sql|jsonl?|ya?ml|env|pem|ps1|sh|md|txt)$/i

function publicText(value) {
  return !sensitive.test(value) && !sourceName.test(value) &&
    (!account || !value.toLowerCase().split(/[\s/]+/u).includes(account))
}

export function modelIdentifier(value) {
  return typeof value === 'string' && /^(?=.{1,160}$)(?!.*\.\.)(?![A-Za-z]:\/)[\w-][\w.:@-]*(?:\/[\w-][\w.:@-]*)?$/.test(value) &&
    !/@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value) && publicText(value)
}

export function publicLabel(value, fallback = null) {
  return typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N} ._()+:-]{0,95}$/u.test(value) && publicText(value) ? value : fallback
}

export function toolIdentifier(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(value) && publicText(value)
}

export function policyIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9.+_-]{0,79}$/i.test(value) && publicText(value)
}

function fields(obj, keys, accept) {
  if (!obj || typeof obj !== 'object') return undefined
  return Object.fromEntries(keys.filter(k => accept(obj[k])).map(k => [k, obj[k]]))
}

// Called only after validating the identifiers, tiers, prices and declared abilities.
export function configModel(model) {
  const { id, tier, provider, apiModel, clientModelId, apiProtocol, contextK, priceIn,
    priceInCached, priceOut, speedTps, deprecated } = model
  return {
    id, tier, provider, apiModel, clientModelId, apiProtocol, contextK, priceIn, priceInCached, priceOut, speedTps, deprecated,
    name: publicLabel(model.name, id), note: null, region: publicLabel(model.region),
    thinking: publicLabel(model.thinking), tools: model.tools?.filter(toolIdentifier),
    caps: fields(model.caps, ['reasoning', 'coding', 'chinese', 'writing', 'agentic'], Number.isFinite),
    modalities: fields(model.modalities, ['text', 'image', 'audio', 'video'], v => typeof v === 'boolean'),
    physics: fields(model.physics, ['baseTtftMs', 'prefillTps', 'decodeTps', 'contextSweetSpot',
      'kvDecayAlpha', 'inputCostPer1M', 'outputCostPer1M'], Number.isFinite),
    ...(typeof model.openWeights === 'boolean' ? { openWeights: model.openWeights } : {}),
    ...(Number.isFinite(model.minThinkingBudget) ? { minThinkingBudget: model.minThinkingBudget } : {}),
    ...(publicLabel(model.effortDefault) ? { effortDefault: model.effortDefault } : {}),
  }
}
