import { MODALITIES, normalizeContext } from './context.mjs'

const HEURISTIC = { kind: 'heuristic', calibration: 'uncalibrated' }

// Each rule describes an action or deliverable. Topic nouns alone are intentionally weak evidence.
const PROOF = /证明|严格推导|(?:^|\s)证\s*[:：]|\b(?:prove|give (?:a|the) proof|show rigorously|derive .{1,60} from first principles)\b/iu
const CODE_SIGNATURE = /(?:^|\n)\s*(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\(|(?:^|\n)\s*(?:export\s+)?(?:function\s+[a-zA-Z_]\w*\s*\(|class\s+[A-Z]\w*\s*(?:\(|extends|implements|\{)|public\s+(?:static\s+)?\w+\s+\w+\s*\()/u
const CODE_ACTION = /重构|重写.{0,12}(?:实现|脚本|程序|接口)|迁移.{0,20}(?:库|数据库|服务|系统)|(?:bug|diff|脚本|代码|接口|函数).{0,24}(?:修好|修复|打补丁|改对)|(?:写|编写)(?!.{0,28}(?:文案|故事|一句|一篇|图注|说明|通知|道歉|讲稿|大纲|小结|感谢|邮件|标题|简介|稿子|公告|短文|帖子|文章|博客|心得|教程|文档)).{0,24}(?:脚本|代码|补丁|程序|接口|函数|算法|爬虫|解析器|实现|测试|正则|\b(?:sql|python|javascript|typescript|rust|java|go)\b)|(?:修复|修好|修正|改好|排查|解决).{0,64}(?:bug|报错|异常|崩溃|死锁|泄漏|代码|接口|函数|脚本|\.(?:ts|js|py|java|go|rs)\b)|(?:修复|改好|补好|修改|更新|实现|审查|部署|编写|加上?|补).{0,24}(?:脚本|代码|补丁|程序|接口|函数|爬虫|解析器|实现|数据库|测试|权限校验|bug|python|api|diff)|\b(?:refactor|debug|implement)\b|\b(?:fix|patch|correct|add|review|update|write|deploy|migrate|audit|ship|test|create|build)\b[^.!?;:\n]{0,52}\b(?:code|pr|pull request|patch|script|function|program|algorithm|parser|tests?|database|service|implementation|bug|endpoint|api|module|sql|regex|python|javascript|typescript|rust|java|c\+\+|authorization checks?)\b/iu
const WORKFLOW = /(?:执行|运行|自动化|搭建).{0,15}(?:工作流|流程|流水线|多步骤)|(?:联网|上网)(?:查询|检索|查找|搜索)|(?:调用|使用).{0,12}(?:工具|浏览器).{0,8}(?:执行|访问|查找)|\b(?:run|execute|automate|orchestrate|schedule)\b[^.;:\n]{0,50}\b(?:workflow|pipeline|jobs?|tools?)\b|\b(?:fetch|look up|search the web for)\s+(?:today|the current|the latest|[a-z]+\s+online)/iu
const RULES = [
  ['translate', 10, /翻译|译[成为到]|中译英|英译中|本地化成|\b(?:translate|render .{1,45} into (?:english|chinese|spanish|japanese|french))\b/iu],
  ['extract', 9, /抽取|提取|摘出|摘取|筛出|整理成表格|解析成|转成\s*(?:表格|json|csv|markdown|yaml|xml)|(?:只|仅)(?:输出|返回).{0,12}(?:编号|字段|序列号|id\b)|\b(?:extract|ocr|transcribe)\b|\b(?:pull|select|return|copy|list)\b[^.;:\n]{0,60}\b(?:ids?|numbers?|fields?|quantity|columns?|csv|json|first match)\b|\bparse\b[^.;:\n]{0,50}\b(?:into|fields?)\b/iu],
  ['writing', 8, /校对|(?:写|起草|拟|创作|生成|润色).{0,16}(?:文案|故事|一句|一篇|图注|说明|通知|道歉|讲稿|大纲|小结|感谢|邮件|标题|简介|稿子|公告|短文|帖子)|\bproofread\b|\b(?:craft|draft|compose|author|write|develop|create)\b[^.;:\n]{0,42}\b(?:captions?|notes?|release[- ]notes?|blog(?:\s+post)?|articles?|poems?|songs?|speeches?|monologues?|dialogues?|letters?|cover\s+letters?|notices?|announcements?|story|stories|paragraphs?|sentence|essays?|emails?|copy|apology|outlines?|pitches?|slogans?|headlines?|tweets?|posts?|bios?)\b|\bdescribe\s+a\s+(?:vivid|fictional|compelling|unique)\b/iu],
  ['agentic', 9, WORKFLOW],
  ['code', 8, CODE_ACTION],
  ['reasoning', 9, /证明|推导|论证|计算|求解|(?:^|\s)证\s*[:：]|\b(?:prove|derive|calculate|solve|give (?:a|the) proof|show rigorously)\b/iu],
  ['analysis', 8, /分析|总结|摘要|对比|对照|归纳|评估|审计|综述|解读|研判|\b(?:analy[sz]e|summari[sz]e|compare|assess|evaluate|audit|identify the (?:difference|cause)|synthesi[sz]e|recap|distill|tl;?dr)\b|\b(?:give|provide|write)\s+(?:me\s+)?(?:a\s+)?(?:brief|short|concise)?\s*(?:summary|overview|recap)\b/iu],
  ['chat', 9, /扮演|模拟面试|陪聊|陪练|跟我聊天|\b(?:role[- ]?play|play the role of|pretend (?:you(?:'re| are)|to be)|imagine you(?:'re| are)|act as (?:a|an)\b|if you were (?:a|an)\b|as a (?:pirate|medieval|detective|teacher|coach|interviewer|chef|knight|character|wizard|historian|scientist|ceo|manager|customer|concierge)|chat with me)\b/iu],
  ['knowledge', 7, /什么是|是什么意思|解释|讲解|怎么理解|如何理解|科普|有(?:什么|何)区别|区别(?:是什么|在哪)|为什么会|原理是什么|是什么原理|(?:怎么|如何)工作|\b(?:what (?:is|are|does)|explain|define|tell me what|how does|why does)\b/iu],
]
const MEDIA_NOUNS = {
  video: /视频|影片|录像|\b(?:videos?|clips?|footage)\b|\.(?:mp4|mov|webm)\b/iu,
  audio: /音频|录音|语音|\b(?:audio|recordings?|voice notes?)\b|\.(?:mp3|wav|m4a)\b/iu,
  image: /图片|图像|照片|截图|平面图|这张图|图表|铭牌|\b(?:images?|pictures?|photos?|screenshots?|scans?|diagrams?)\b|\.(?:png|jpe?g|webp|gif)\b|!\[/iu,
}
const MEDIA_ACTION = /(?:看|观察|查看|读|检查|辨别|识别|识读|读出|描述|扫描|听|提取|数一数|对比|分析|总结).{0,24}(?:图|照片|视频|影片|录音|音频|铭牌)|(?:从|在).{0,14}(?:图|照片|视频|录音|音频|铭牌).{0,16}(?:提取|识别|读出|找出|描述)|\b(?:inspect|view|look at|describe|watch|listen to|read|count|extract|identify|transcribe|compare|summari[sz]e|analy[sz]e)\b[^.!?;:\n]{0,70}\b(?:images?|pictures?|photos?|screenshots?|scans?|diagrams?|videos?|clips?|footage|audio|recordings?|voice notes?|attached)\b/iu
const VISUAL_QUESTION = /(?:图|照片|截图)(?:里|上|中).{0,8}(?:有|写|显示)|\bwhat (?:is|are) (?:in|written on|shown in)\b/iu
const IMAGE_FIELD_REQUEST = /\b(?:extract|read)\b[^.!?;\n]{0,40}\b(?:title|caption|label|text)\s+(?:from|on|in)\s+(?:the |this |that )?(?:attached )?(?:images?|pictures?|photos?|screenshots?)\b(?!\s+metadata\b)|(?:从|在).{0,12}(?:截图|照片|图片).{0,12}(?:提取|读取|读出).{0,8}(?:标题|图注|标签|文字)|(?:提取|读取|读出).{0,12}(?:截图|照片|图片)(?:里|中|上)(?:的)?(?:标题|图注|标签|文字)/iu
const DETACHED_DOCUMENT = /\b(?:attached|uploaded)\s+(?:files?|documents?|books?|pdfs?|spreadsheets?)\b|附件(?:中|里|的)|上传的(?:文档|文件)/iu

const SCOPE_SEPARATOR = /^\s*(?:-{3,}|={3,}|<{3,}|BEGIN (?:MATERIAL|SOURCE|TEXT))\s*$/iu
const MATERIAL_HEADER = /(?:^|\s)(?:source(?: text)?|material|original text|input text)\s*[:：]|(?:原文|材料|正文|输入文本)\s*[:：]/iu
const MATERIAL_ACTION = /翻译|译成|译为|提取|抽取|摘要|总结|对比|写一句|\b(?:translate|summari[sz]e|extract|parse|draft|compose)\b/iu
const CLAUSE_BREAK = /[,，。！？；;\n]|(?<=[.!?])\s+|而是|但是|不过|改为|只(?:需|要)(?=.)|仅需|\b(?:but|instead|rather than)\b/iu
const NEGATION = /不(?:需要|要求|必|用|要|做|执行|修复|修改|改代码|部署|翻译|审计|分析|提取|重构|写|读|看|听|调用|运行)|无需|无须|请勿|禁止|别(?=翻|译|修|写|看|读|听|执|部|改|分|用|抽|提|审)|\b(?:do not|don['’]t|not asking|no need to|no|skip|without|avoid|never|not required)\b/iu
const REPORTED_TEXT = /^(?:据?(?:材料|原文|日志|引用)(?:提到|显示|写着|说)|(?:the\s+)?(?:log|transcript|excerpt|source|material)\s+(?:says|reads|states|mentions|contains)\b)/iu
const TUTORIAL = /^(?:请\s*|please\s+)?(?:解释(?:一下)?|教我(?:如何|怎么)|什么是|什么叫|定义(?:一下)?|介绍(?:一下)?|(?:explain|define|teach me)\b|what\s+(?:is|are|does)\b|how\s+does\b)/iu
const QUANTIFIED_QUESTION = /^(?:please\s+)?what is the (?:total|sum|average|mean|median|percentage|ratio|area|volume|perimeter|distance|speed|cost|price|profit|remainder|number of|probability)\b/iu

// Low-reasoning deliverables capped at 'medium' unless failureImpact === 'high'
const EFFORT_CAPPED_TYPES = new Set(['translate', 'extract', 'chat'])

function stripInlineCode(line) {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i++]
      continue
    }
    let ticks = 0
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const closeIdx = line.indexOf('`'.repeat(ticks), i + ticks)
    if (closeIdx === -1) {
      out += line.slice(i, i + ticks)
      i += ticks
    } else {
      out += ' '
      i = closeIdx + ticks
    }
  }
  return out
}

function instructionText(text) {
  const kept = []
  let fence = null
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          !line.slice(marker[0].length).trim()) fence = null
      continue
    }
    if (marker) {
      fence = marker[1]
      continue
    }
    if (SCOPE_SEPARATOR.test(line)) break
    if (/^\s*>/.test(line)) continue
    const visible = stripInlineCode(line)
      .replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu, ' ')
    const explicit = MATERIAL_HEADER.exec(visible)
    const colon = visible.search(/[:：]/u)
    if (explicit) {
      kept.push(visible.slice(0, explicit.index))
      break
    }
    if (colon >= 0 && MATERIAL_ACTION.test(visible.slice(0, colon))) {
      kept.push(visible.slice(0, colon))
      break
    }
    kept.push(visible)
  }
  return kept.join('\n').trim()
}

function positiveClauses(text) {
  return text.split(CLAUSE_BREAK).map(part => part.split(NEGATION, 1)[0].trim())
    .filter(part => part && !REPORTED_TEXT.test(part))
}

const REPAIR_VERB = /修复|修好|修正|改好|改对|排查并解决|打补丁|(?:^|\b(?:please|and|then|must|should|you|help|kindly|need to)\s+)(?:fix|repair|resolve|debug|patch|correct)\b(?!\s+(?:for|is|was|has|involves)\b)/iu
const REPAIR_COSMETIC = /错别字|拼写|注释|文案|改名|格式化|不改变行为|测试用例名称|\b(?:typos?|spelling|comments?|wording|rename|test (?:case )?name|formatting|cosmetic|no behavio[u]r(?:al)? changes?)\b/iu
const REPAIR_EXCLUDED = /(?:不应|不准|不要|不得|并非|不是|勿|无需|不必|讲解|如何|怎么|审查|评审|描述|翻译|总结).{0,48}(?:改|修|打补丁)|\bnot\b.{0,36}\b(?:fix|repair|patch)\b|^(?:please )?(?:review|audit|explain|how (?:do|can|to)|describe|summari[sz]e)\b/iu
const REPAIR_IMPLEMENT = /\b(?:implement|apply|write|create) (?:a |the )?(?:fix|patch) for\b/iu
const REPAIR_NO_BEHAVIOR_CHANGE = /不(?:改动?|改变|影响)(?:任何)?(?:代码)?(?:逻辑|行为)|\b(?:without changing|no changes? to) (?:the )?(?:logic|behavio[u]r)\b/iu

function repairActions(goal) {
  const instruction = instructionText(goal)
  if (REPAIR_NO_BEHAVIOR_CHANGE.test(instruction)) return null
  const actions = positiveClauses(instruction).filter(part => !TUTORIAL.test(part))
  if (!actions.some(part => (REPAIR_VERB.test(part) || REPAIR_IMPLEMENT.test(part)) &&
      !REPAIR_EXCLUDED.test(part) && !REPAIR_COSMETIC.test(part))) return null
  return actions
}

// Positive repair intent visible outside quoted/fenced material, independent of failure keywords.
export function isRepairIntent(goal) {
  return repairActions(goal) !== null
}

// A repair request must be visible outside quoted material. Neither task length,
// test-preservation boilerplate nor the high effort default for code is evidence.
export function repairRisk(goal, stakes) {
  const actions = repairActions(goal)
  if (!actions) return null

  const evidence = []
  const signals = actions.join('\n')
  if (/崩溃|异常|报错|错误结果|(?:输出|计算|解析|返回)错误|失败|失效|丢失|不正确|不一致|无法|卡死|泄漏|误判|误删|越界|\b(?:crash(?:es|ed)?|fails?|failing|failure|incorrect(?:ly)?|wrong|unexpected(?:ly)?|broken|regression|throws?|raises?|\w*exceptions?|\w*error|missing|mismatch|hangs?|leaks?|(?:accepts?|allows?|returns?) invalid|rejects? valid)\b/iu.test(signals)) evidence.push('failure')
  if (/复现|重现|堆栈|调用栈|回溯|期望.{0,32}实际|\b(?:reproduc(?:e|es|ible|tion)|traceback|stack trace|minimal example|expected (?:output|result|behavio[u]r))\b/iu.test(signals)) evidence.push('reproduction')
  if (/跨(?:服务|模块|文件)|并发|竞态|死锁|锁竞争|数据损坏|数据丢失|事务回滚|权限绕过|\b(?:concurren(?:cy|t(?:ly)?)|race condition|deadlock|lock contention|data (?:loss|corruption)|cross[- ](?:module|service|file)|atomicity|rollback|authorization bypass)\b/iu.test(signals)) evidence.push('system')
  if (stakes !== 'low') evidence.push('impact')
  if (!evidence.length) return null
  const high = evidence.length > 1 || evidence.includes('system') || evidence.includes('impact')
  return { risk: high ? 'high' : 'medium', evidence, ratio: high ? 0.9 : 0.75 }
}

function asksAboutMedia(clause) {
  return VISUAL_QUESTION.test(clause) || (!TUTORIAL.test(clause) && MEDIA_ACTION.test(clause))
}

function detectModalities(clauses) {
  return MODALITIES.filter(modality => clauses.some(clause => {
    if (modality === 'image' && (/\bocr\b|!\[/iu.test(clause) || IMAGE_FIELD_REQUEST.test(clause))) return true
    if (modality === 'audio' && /\btranscribe\b|转录/iu.test(clause) && MEDIA_NOUNS.audio.test(clause)) return true
    if (/术语|概念|文件名|路径|链接|标题|\b(?:define|caption about|file ?names?|paths?|extensions?|urls?|titles?|video transcripts?)\b/iu.test(clause)) return false
    return MEDIA_NOUNS[modality].test(clause) && asksAboutMedia(clause)
  }))
}

function classify(clauses, modalities, context) {
  if (context.taskType) {
    return {
      taskType: {
        value: context.taskType, confidence: 1, confidenceKind: 'host_provided', calibration: 'uncalibrated',
        evidence: ['宿主提供任务类型'],
      },
      taskTypeAlt: null,
      secondaryTaskTypes: [],
      unclear: false,
    }
  }
  const fullInstruction = clauses.join('\n')
  const numbers = fullInstruction.match(/\b\d+(?:\.\d+)?\b/gu) ?? []
  const quantified = clauses.some(clause => QUANTIFIED_QUESTION.test(clause)) && (numbers.length >= 2 ||
    (numbers.length === 1 && /\b(?:each|per|radius|diameter|side length)\b/iu.test(fullInstruction)))
  const ranked = RULES.map(([value, weight, pattern]) => {
    let score = 0
    for (const [index, clause] of clauses.entries()) {
      const quantitative = quantified && QUANTIFIED_QUESTION.test(clause)
      if (quantitative && value === 'knowledge') continue
      const match = (TUTORIAL.test(clause) && !quantitative ? 'explain' : clause).match(pattern)
      if (match) score = Math.max(score, weight + (index === 0 ? 2 : 0) + (match.index <= 5 ? 1 : 0))
    }
    return { value, score }
  })
  const specificOutput = ranked.some(item => item.score && ['translate', 'extract'].includes(item.value))
  // Detect bare function/class signatures (e.g., HumanEval code completion) and boost code above docstring 'return'
  if (CODE_SIGNATURE.test(fullInstruction)) {
    const codeItem = ranked.find(item => item.value === 'code')
    if (codeItem) codeItem.score = Math.max(codeItem.score, 12)
  }
  // Detect quantitative math word problems (numbers + quantitative question, e.g., GSM8K)
  const hasMathWordProblem = /\d/.test(fullInstruction) &&
    /\b(?:how (?:many|much|long|far|fast|old)|what (?:is|was|will be) the (?:total|sum|average|mean|median|percentage|ratio|area|volume|perimeter|distance|speed|cost|price|profit|remainder|number of|probability)|total (?:cost|number|amount|price|distance)|per (?:hour|day|week|month|year|mile|km))\b|一共(?:多少|有几)|总共(?:多少|有几)|平均(?:每|多少)|百分比/iu.test(fullInstruction)
  if (!specificOutput && (quantified || (hasMathWordProblem && !clauses.some(c => TUTORIAL.test(c))))) {
    const reasoningItem = ranked.find(item => item.value === 'reasoning')
    if (reasoningItem) reasoningItem.score = Math.max(reasoningItem.score, 10)
  }
  if (!specificOutput && modalities.length && clauses.some(asksAboutMedia)) {
    ranked.push({ value: 'multimodal', score: 9 + (asksAboutMedia(clauses[0]) ? 2 : 0) })
  }
  ranked.sort((a, b) => b.score - a.score)
  const [top, second] = ranked
  const gap = top.score - second.score
  const confidence = !top.score ? 0.35 : !second.score ? 0.88 : Math.min(0.88, (58 + gap * 5) / 100)
  // Capture close secondary task types for compound-task capability blending
  const secondaryTaskTypes = top.score
    ? ranked.slice(1).filter(item => item.score > 0 && top.score - item.score <= 3).slice(0, 2).map(item => ({
      value: item.value,
      score: item.score,
      weight: Math.round((item.score / (top.score + item.score)) * 100) / 100,
    }))
    : []

  return {
    taskType: {
      value: top.score ? top.value : 'knowledge',
      confidence, confidenceKind: 'heuristic', calibration: 'uncalibrated',
      evidence: top.score ? [`指令匹配：${top.value}（规则分 ${top.score}）`] : ['未识别可执行目标，采用通用问答兜底'],
    },
    taskTypeAlt: second.score ? {
      value: second.value,
      confidence: 0.45, confidenceKind: 'heuristic', calibration: 'uncalibrated',
    } : null,
    secondaryTaskTypes,
    unclear: !top.score || gap <= 1,
  }
}

function estimateTokens(text) {
  if (!text) return 0
  let cjk = 0, other = 0
  for (const ch of text) {
    if (/[一-鿿　-〿＀-￯]/u.test(ch)) cjk++
    else other++
  }
  return Math.round(cjk * 0.75 + other * 0.325 + text.split(/\s+/u).length * 0.2)
}

const BASE_COMPLEXITY = {
  code: 42, agentic: 52, reasoning: 28, writing: 18, translate: 14,
  analysis: 40, extract: 14, multimodal: 27, chat: 15, knowledge: 16,
}

function complexityOf(type, text, positive) {
  let value = BASE_COMPLEXITY[type]
  const evidence = [`按任务类型 ${type} 取基础复杂度`]
  if (type === 'reasoning' && PROOF.test(positive)) {
    value += 46
    evidence.push('要求证明或严格推导')
  } else if (type === 'reasoning' && /(?:条件|已知).{0,40}概率|\b(?:posterior|conditional probability|base rate|derive)\b/iu.test(positive)) {
    value += 14
    evidence.push('需要结合条件进行推导')
  }
  if (/\b(?:zero[- ]downtime|distributed|architecture|atomic(?:ity)?|cross[- ](?:service|file)|rollback plan)\b|零停机|分布式|跨服务|多文件|原子性|回滚/iu.test(positive)) {
    value += 25
    evidence.push('涉及系统级约束或跨组件工作')
  }
  const steps = positive.match(/然后|最后|第一步|第二步|接着|阶段|\b(?:then|finally|next|step \d+)\b/giu)?.length ?? 0
  if (steps) {
    value += Math.min(16, 6 * steps)
    evidence.push('包含顺序步骤')
  }
  const constraints = text.match(/必须|禁止|不能|只能|至少|最多|不超过|\b(?:must|at least|at most|exactly|no more than)\b/giu)?.length ?? 0
  if (constraints) {
    value += Math.min(15, 5 * constraints)
    evidence.push('包含显式执行约束')
  }
  return { value: Math.min(98, value), ...HEURISTIC, evidence }
}

function impactOf(type, positive, declared) {
  if (declared) return { value: declared, kind: 'host_provided', evidence: ['宿主声明失败影响'] }
  const changesProd = /\b(?:deploy|migrate|roll out|switch|delete|drop)\b[^.!?;]{0,65}\b(?:production|prod|live database)\b|(?:部署|迁移|清空|删除|切换|更新).{0,20}(?:生产|线上)|生产.{0,18}(?:迁移|部署|切换)/iu.test(positive)
  const sensitiveDecision = type === 'analysis' && /(?:诊断|处方|禁忌|用药风险|投资建议|法律意见|合规风险)|\b(?:medical advice|diagnos(?:e|is)|prescrib(?:e|ing)|contraindication|investment advice|compliance risk|legal opinion)\b/iu.test(positive)
  if (changesProd || sensitiveDecision) {
    return { value: 'high', ...HEURISTIC, evidence: [changesProd ? '涉及实际生产变更' : '要求评估高影响决策'] }
  }
  if (type === 'code' && /权限校验|访问控制|\b(?:authorization checks?|access control|security issues)\b/iu.test(positive)) {
    return { value: 'medium', ...HEURISTIC, evidence: ['涉及访问控制或权限校验'] }
  }
  return { value: 'low', ...HEURISTIC, evidence: ['指令中未识别高影响动作'] }
}

export function effortFor(type, complexity, impact) {
  if (impact === 'high') return { value: 'max', confidence: 0.9, ...HEURISTIC, evidence: ['高失败影响'] }
  if (EFFORT_CAPPED_TYPES.has(type)) {
    if (complexity < 25) return { value: 'low', confidence: 0.85, ...HEURISTIC, evidence: [`低复杂度 ${type} 任务`] }
    return { value: 'medium', confidence: 0.82, ...HEURISTIC, evidence: [`${type} 任务复杂度上升，封顶于 medium 档以避免过度思考`] }
  }
  if (complexity >= 70) return { value: 'max', confidence: 0.85, ...HEURISTIC, evidence: ['复杂度达到高档阈值'] }
  if (complexity < 25) return { value: 'low', confidence: 0.8, ...HEURISTIC, evidence: ['低复杂度任务'] }
  if (complexity < 40) return { value: 'medium', confidence: 0.8, ...HEURISTIC, evidence: [`${type} 任务处于中等复杂度区间`] }
  return { value: 'high', confidence: 0.8, ...HEURISTIC, evidence: [`${type} 任务需要常规深度推理`] }
}

export function analyze(prompt, suppliedContext, { applyRadar = false } = {}) {
  const context = normalizeContext(suppliedContext)
  const text = String(prompt ?? '').trim()
  const instruction = instructionText(context.goal ?? text)
  const clauses = positiveClauses(instruction)
  const positive = clauses.join('\n')
  const actions = clauses.filter(clause => !TUTORIAL.test(clause)).join('\n')
  const modalities = context.inputTypes === undefined
    ? detectModalities(clauses)
    : MODALITIES.filter(modality => context.inputTypes.includes(modality))
  const { taskType, taskTypeAlt, secondaryTaskTypes, unclear } = classify(clauses, modalities, context)
  const complexity = complexityOf(taskType.value, instruction, actions)
  const radar = context.workspaceRadar
  if (applyRadar && radar && ['code', 'agentic', 'analysis'].includes(taskType.value)) {
    const engineering = radar.dominantDomain && radar.dominantDomain !== 'docs'
    const risk = radar.confidence * (0.55 * radar.blastRadiusScore + 0.25 * radar.churnHotspotScore
      + 0.2 * radar.structuralRiskScore)
    const boost = Math.round(12 * risk)
    if (boost) {
      complexity.value = Math.min(98, complexity.value + boost)
      complexity.evidence.push(`工程变更风险 +${boost}`)
    }
    if (engineering && !context.taskType && risk > 0 && !secondaryTaskTypes.some(item => item.value === 'code') && taskType.value !== 'code') {
      // A separate small capability blend avoids assigning a full secondary task weight.
      complexity.codePrior = 0.08 * risk
    }
  }
  const failureImpact = impactOf(taskType.value, actions, context.failureImpact)
  const estTokensIn = context.inputTokens ?? estimateTokens(context.goal && context.goal !== text ? context.goal + '\n' + text : text)
  const cjk = text.match(/[一-鿿]/gu)?.length ?? 0
  const expectedOutputTokens = context.expectedOutputTokens ?? null
  const contextTokens = expectedOutputTokens === null ? Math.ceil(estTokensIn * 1.6) : estTokensIn + expectedOutputTokens
  const maxEstimatedUsd = context.budget?.maxEstimatedUsd ?? null
  const cacheHitRate = context.cacheHitRate ?? 0
  const explicitlyLong = /全文|整篇|整个文档|整本|全量|所有文件|\b(?:entire|whole|full)\s+(?:file|document|book|corpus)\b/iu.test(positive)

  const reasons = []
  const missingFields = []
  if (unclear) {
    reasons.push(taskTypeAlt ? '多个目标接近，请明确首要交付物' : '缺少明确的任务动作或交付物')
    missingFields.push('context.goal or context.taskType')
  }
  const missingMaterialTokens = explicitlyLong && estTokensIn < 200
  const missingAttachmentTokens = maxEstimatedUsd !== null &&
    (modalities.length > 0 || context.inputTypes?.includes('document') || DETACHED_DOCUMENT.test(positive))
  if (context.inputTokens === undefined && (missingMaterialTokens || missingAttachmentTokens)) {
    reasons.push('材料未计入完整输入 token，需要宿主提供总量')
    missingFields.push('context.inputTokens')
  }
  if (maxEstimatedUsd !== null && expectedOutputTokens === null) {
    reasons.push('计算任务预算需要预计输出 token')
    missingFields.push('context.expectedOutputTokens')
  }
  const budgetMissingFields = maxEstimatedUsd === null ? [] : missingFields.filter(
    field => field === 'context.inputTokens' || field === 'context.expectedOutputTokens',
  )

  const holdReasons = []
  if (unclear) holdReasons.push(reasons[0])
  if (failureImpact.value === 'high') holdReasons.push('高失败影响')
  if (failureImpact.value === 'medium') holdReasons.push('中等失败影响')

  // Refine hold mode: medium impact on clear, capped/low-complexity tasks raises effort only
  const holdMode = !holdReasons.length
    ? 'none'
    : (failureImpact.value === 'high' || unclear || !EFFORT_CAPPED_TYPES.has(taskType.value))
      ? 'raise_tier_and_effort'
      : 'raise_effort_only'

  const initialEffort = effortFor(taskType.value, complexity.value, failureImpact.value)
  let effort = { ...initialEffort, beforeHold: initialEffort.value }
  if (holdReasons.length) {
    if (holdMode === 'raise_effort_only' && initialEffort.value === 'low') {
      effort = {
        ...initialEffort,
        value: 'medium',
        beforeHold: 'low',
        evidence: [...initialEffort.evidence, '中等影响门控将思考建议由 low 调至 medium'],
      }
    } else if (holdMode === 'raise_tier_and_effort' && (initialEffort.value === 'low' || (unclear && initialEffort.value === 'medium'))) {
      effort = {
        ...initialEffort,
        value: 'high',
        beforeHold: initialEffort.value,
        evidence: [...initialEffort.evidence, `门控将思考建议由 ${initialEffort.value} 调至 high`],
      }
    }
  }

  return {
    taskType, taskTypeAlt, secondaryTaskTypes, complexity, effort,
    ...(radar ? { workspaceRadar: radar } : {}),
    ambiguity: { value: unclear ? 'high' : reasons.length ? 'medium' : 'low', ...HEURISTIC, reasons, missingFields },
    failureImpact,
    estTokensIn,
    chineseRatio: text.length ? Math.round(cjk / text.length * 100) / 100 : 0,
    needsLongContext: contextTokens > 20000 || explicitlyLong,
    modality: modalities[0] ?? 'none',
    modalities,
    needsRealtime: /\b(?:latest|today|real[- ]time|current exchange rate|live data)\b|最新|实时|今天|本周/iu.test(positive),
    stakes: failureImpact.value,
    requirements: {
      modalities, tools: context.requiredTools ?? [], inputTokens: estTokensIn,
      inputTokensKind: context.inputTokens === undefined ? 'estimated' : 'host_provided',
      expectedOutputTokens, cacheHitRate, contextTokens, maxEstimatedUsd, budgetMissingFields,
    },
    hold: holdReasons.length > 0,
    holdMode,
    holdReasons,
  }
}
