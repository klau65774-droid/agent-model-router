import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'

export const DOMAINS = ['ui', 'api_backend', 'systems_native', 'data_schema', 'infra_ci', 'docs']
const EXTENSIONS = new Set('ts tsx js mjs cjs jsx vue svelte css scss html java kt py go rb php cs rs c h cpp hpp swift sql prisma proto yaml yml tf md rst txt json sh ps1'.split(' '))
const SKIP = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', '.next', 'target', 'vendor', 'coverage', '.cache', '__pycache__'])
const sensitive = /(?:^|[/_.-])(?:migrations?|auth(?:n|z|entication|orization)?|oauth|routers?|routing|routes?)(?:$|[/_.-])/i
const unit = n => Number.isFinite(n) ? Math.max(0, Math.min(n, 1)) : 0
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0
const round = n => Math.round(unit(n) * 1000) / 1000

// Whitelist both keys and values. A host-provided summary must never smuggle paths into debug output.
export function sanitizeRadar(raw = {}) {
  raw ??= {}
  const ratios = {}
  for (const key of [...EXTENSIONS, 'other']) {
    const ratio = round(raw.extensionRatios?.[key])
    if (ratio) ratios[key] = ratio
  }
  return {
    dominantDomain: DOMAINS.includes(raw.dominantDomain) ? raw.dominantDomain : null,
    blastRadiusScore: round(raw.blastRadiusScore),
    crossLayerCoupling: raw.crossLayerCoupling === true,
    churnHotspotScore: round(raw.churnHotspotScore),
    structuralRiskScore: round(raw.structuralRiskScore),
    changeScope: {
      files: count(raw.changeScope?.files), lines: count(raw.changeScope?.lines),
      layers: DOMAINS.filter(layer => Array.isArray(raw.changeScope?.layers) && raw.changeScope.layers.includes(layer)),
      sampled: Math.min(8, count(raw.changeScope?.sampled)),
    },
    extensionRatios: ratios,
    confidence: round(raw.confidence),
    scanMs: Number.isFinite(raw.scanMs) ? Math.max(0, Math.round(raw.scanMs * 100) / 100) : 0,
    degraded: raw.degraded === true,
    ...(raw.cached === true ? { cached: true } : {}),
    ...(raw.prewarmed === true ? { prewarmed: true, ageMs: count(raw.ageMs) } : {}),
    ...(raw.gitBackoff === true ? { gitBackoff: true } : {}),
  }
}

function layerOf(file) {
  if (/\.(md|rst|txt)$|(^|\/)(docs?|manual)\//i.test(file)) return 'docs'
  if (/\.(sql|prisma|proto)$|(^|\/)(schema|migrations?|database|db)\//i.test(file)) return 'data_schema'
  if (/\.(tf|ya?ml|sh|ps1)$|(^|\/)(\.github|deploy|ci|infra|dockerfile|k8s)\b/i.test(file)) return 'infra_ci'
  if (/\.(tsx|jsx|vue|svelte|s?css|html)$|(^|\/)(pages|components|ui|frontend|web)\//i.test(file)) return 'ui'
  if (/\.(rs|c|h|cpp|hpp|swift)$|(^|\/)(native|kernel)\//i.test(file)) return 'systems_native'
  return 'api_backend'
}

function query(cwd, args, deadline, run) {
  const ms = Math.floor(deadline - performance.now())
  if (ms < 2) return Promise.resolve(null)
  return new Promise(resolveQuery => {
    let child
    // Resolve on deadline even when a descendant keeps the stdout pipe open.
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL') } catch {}
      resolveQuery(null)
    }, ms)
    try {
      child = run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
        cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: ms,
        killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      }, (err, stdout) => {
        clearTimeout(timer)
        resolveQuery(err || typeof stdout !== 'string' ? null : stdout)
      })
    } catch {
      clearTimeout(timer)
      resolveQuery(null)
    }
  })
}

function shallow(root, files, end) {
  const queue = [[root, 0]]
  for (let n = 0; n < queue.length && files.size < 500 && performance.now() < end; n++) {
    const [dir, depth] = queue[n]
    let handle
    try {
      handle = opendirSync(dir)
      while (files.size < 500 && performance.now() < end) {
        const entry = handle.readSync()
        if (!entry) break
        if (entry.isSymbolicLink() || SKIP.has(entry.name.toLowerCase())) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory() && depth < 3 && queue.length < 500) queue.push([full, depth + 1])
        if (entry.isFile()) files.add(relative(root, full).split(sep).join('/'))
      }
    } catch {
      // Fallback always has reduced confidence, including unreadable directories.
    } finally { try { handle?.closeSync() } catch {} }
  }
}

// Slow Git for Windows can exceed the entire budget just starting a process.
// As a low-confidence fallback, compare only tracked sizes/mtimes in a small v2/v3 index.
// No object data, untracked files, history, staged-only edits or content are inferred.
function trackedChanges(root, files, end) {
  if (performance.now() >= end) return false
  try {
    const dir = join(root, '.git')
    if (!lstatSync(dir).isDirectory()) return false
    const index = join(dir, 'index')
    const stat = lstatSync(index)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return false
    const data = readFileSync(index)
    if (data.toString('ascii', 0, 4) !== 'DIRC' || ![2, 3].includes(data.readUInt32BE(4))) return false
    const limit = Math.min(data.readUInt32BE(8), 500)
    let pos = 12
    for (let i = 0; i < limit && performance.now() < end; i++) {
      const flags = data.readUInt16BE(pos + 60)
      const start = pos + ((flags & 0x4000) ? 64 : 62)
      const stop = data.indexOf(0, start)
      if (stop < start || stop - start !== (flags & 0xfff)) break
      const file = data.toString('utf8', start, stop)
      const size = data.readUInt32BE(pos + 36)
      const modified = data.readUInt32BE(pos + 8)
      pos += Math.ceil((stop + 1 - pos) / 8) * 8
      if (!file || /[:\\]/.test(file) || isAbsolute(file) || file.split('/').some(part => part === '..' || SKIP.has(part))) continue
      const st = lstatSync(join(root, file), { throwIfNoEntry: false })
      if (!st || st.size !== size || Math.floor(st.mtimeMs / 1000) !== modified) files.add(file)
    }
    return true
  } catch { return false }
}

function sample(root, file) {
  if (isAbsolute(file) || file.split(/[\\/]/).some(part => part === '..' || SKIP.has(part)) || /[:\\]/.test(file)) return null
  const full = resolve(root, file)
  const rel = relative(root, realpathSync.native(full))
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !lstatSync(full).isFile()) return null
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size >= 65536 || !st.size) return null
    const data = Buffer.alloc(st.size)
    const size = readSync(fd, data, 0, st.size, 0)
    if (data.includes(0)) return null
    const text = data.toString('utf8', 0, size)
    let depth = 0, peak = 0, indent = 0, leading = true
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c === 123) depth++
      if (c === 125) depth = Math.max(0, depth - 1)
      if (c === 10) { leading = true; indent = 0 }
      else if (leading && (c === 32 || c === 9)) indent += c === 9 ? 4 : 1
      else leading = false
      peak = Math.max(peak, depth, indent / 4)
    }
    const hits = text.match(/\b(?:async|await|mutex|lock|unsafe|atomic|transaction|synchronized|concurrent|goroutine|rollback|commit)\b/gi)?.length ?? 0
    return unit(peak / 18 + hits * 100 / Math.max(400, size))
  } finally { closeSync(fd) }
}

const summaries = new Map()
const unavailableUntil = new Map()

// Explicit opt-in for a long-lived host. Only a successful, bounded Git scan can
// populate a snapshot. A slow refresh must never extend a routing deadline.
export function createWorkspaceRadar({ cwd = process.cwd(), structural = false } = {}) {
  const root = resolve(cwd)
  let snapshot, pending, lastAttempt = -Infinity
  function refresh() {
    if (pending) return pending
    lastAttempt = performance.now()
    pending = scanWorkspace({ cwd: root, structural, timeoutMs: 1500, cacheMs: 0 })
      .then(signal => {
        if (!signal.degraded) snapshot = { signal: structuredClone(signal), time: performance.now() }
        else snapshot = null
        return signal
      })
      .finally(() => { pending = null })
    return pending
  }
  function read(options) {
    if (options.cacheMs === 0 || options.structural !== structural ||
        resolve(options.cwd ?? process.cwd()) !== root) return null
    const now = performance.now()
    const age = snapshot ? now - snapshot.time : Infinity
    if (!pending && age >= 1000 && now - lastAttempt >= 1000) {
      lastAttempt = now
      setImmediate(() => { if (!pending) void refresh() })
    }
    if (age >= 2000) return null
    return { ...structuredClone(snapshot.signal), cached: true, prewarmed: true, ageMs: Math.floor(age), scanMs: 0 }
  }
  return { refresh, read }
}

export async function scanWorkspace({ cwd = process.cwd(), timeoutMs = 45, structural = false, history = true, cacheMs = 500 } = {}, run = execFile) {
  const start = performance.now()
  // Offline diagnostics can request a longer interval. routeOnline caps it at 45 ms.
  const end = start + Math.min(5000, Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : 45))
  const key = run === execFile && typeof cwd === 'string'
    ? createHash('sha256').update(JSON.stringify([resolve(cwd), structural, history, timeoutMs])).digest('hex').slice(0, 32) : null
  const prior = summaries.get(key)
  if (prior && start - prior.time < Math.min(1000, cacheMs)) {
    return { ...structuredClone(prior.signal), scanMs: 0, cached: true }
  }
  const files = new Set(), diffFiles = new Set(), recent = new Map()
  const gitBackoff = Boolean(key && unavailableUntil.get(key) > start)
  let degraded = false, lines = 0, sampled = 0, structuralRiskScore = 0, fallback = false
  try {
    const root = realpathSync.native(cwd)
    const windows = process.platform === 'win32'
    const deadline = end - Math.min((end - start) / 1.7, windows ? 26 : 6)
    const pending = gitBackoff ? [null, null, null] : Promise.all([
      query(root, ['status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--ignore-submodules=all'], deadline, run),
      windows && deadline - performance.now() < 10 ? null :
        query(root, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--'], deadline, run),
      history && deadline - performance.now() >= 10
        ? query(root, ['log', '-n', '20', '--name-only', '--pretty=format:', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--'], deadline, run) : '',
    ])
    // On Windows, process creation alone can consume the query budget. Overlap the
    // metadata fallback with the Git wait. Discard it if a real status arrives.
    const preliminary = new Set()
    const prechecked = windows && !gitBackoff && end - start <= 45 && performance.now() - start > 5 &&
      trackedChanges(root, preliminary, Math.min(end - 7, performance.now() + 7))
    const [status, diff, log] = await pending
    // Do not launch a new batch of processes on every request during an outage.
    // This is independent of signal caching. Metadata is still rescanned on a cache miss.
    if (key && !gitBackoff && status === null && diff === null) {
      if (unavailableUntil.size >= 16) unavailableUntil.delete(unavailableUntil.keys().next().value)
      unavailableUntil.set(key, performance.now() + 1000)
    }
    degraded = status === null || diff === null || log === null
    for (const row of (status ?? '').split('\0')) {
      if (files.size >= 500 || performance.now() >= end) { degraded = true; break }
      if (row.length > 3) files.add(row.slice(3))
    }
    for (const row of (diff ?? '').split('\0')) {
      if (diffFiles.size >= 500 || performance.now() >= end) { degraded = true; break }
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row)
      if (!match) continue
      const file = match[3]
      if (files.size < 500) files.add(file)
      lines += (Number(match[1]) || 0) + (Number(match[2]) || 0)
      if (match[1] !== '-' && files.has(file)) diffFiles.add(file)
    }
    for (const row of (log ?? '').split('\0')) {
      if (performance.now() >= end) { degraded = true; break }
      const file = row.replace(/^\n+/, '')
      if (files.has(file)) recent.set(file, (recent.get(file) ?? 0) + 1)
    }
    const fallbackEnd = Math.min(end - 4, performance.now() + 8)
    if (status === null && !files.size && prechecked) {
      for (const file of preliminary) files.add(file)
    } else if (status === null && !files.size && !trackedChanges(root, files, fallbackEnd)) {
      fallback = true
      shallow(root, files, fallbackEnd)
    }
    if (structural) {
      const until = Math.min(end, performance.now() + 10)
      let attempted = 0
      for (const file of diffFiles) {
        if (attempted++ >= 8) break
        if (performance.now() >= until) { degraded = true; break }
        try {
          const risk = sample(root, file)
          if (risk !== null) { sampled++; structuralRiskScore = Math.max(structuralRiskScore, risk) }
        } catch { degraded = true }
      }
      if (performance.now() > until) degraded = true
    }
  } catch { degraded = true }

  const counts = new Map(), ratios = {}
  let critical = false, overlap = 0
  for (const file of files) {
    const domain = layerOf(file)
    counts.set(domain, (counts.get(domain) ?? 0) + 1)
    critical ||= sensitive.test(file)
    const ext = extname(file).slice(1).toLowerCase()
    const key = EXTENSIONS.has(ext) ? ext : 'other'
    ratios[key] = (ratios[key] ?? 0) + 1 / files.size
    const hits = recent.get(file) ?? 0
    if (hits >= 2) overlap += unit(hits / 4)
  }
  const layers = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a))
  const crossLayerCoupling = !fallback && (layers.length >= 3 || critical)
  const scanMs = performance.now() - start
  degraded ||= start + scanMs >= end
  const signal = sanitizeRadar({
    dominantDomain: layers[0], extensionRatios: ratios, crossLayerCoupling,
    blastRadiusScore: fallback || !files.size ? 0 : (crossLayerCoupling ? 0.72 : 0.09 * layers.length)
      + 0.18 * unit(files.size / 25) + 0.1 * unit(lines / 1000),
    churnHotspotScore: overlap / Math.max(1, files.size), structuralRiskScore,
    changeScope: { files: fallback ? 0 : files.size, layers, lines, sampled }, gitBackoff,
    confidence: !files.size ? 0 : fallback ? 0.15 : degraded ? 0.45 : 0.95, scanMs, degraded,
  })
  if (key && cacheMs > 0 && !(degraded && !files.size)) {
    if (summaries.size >= 16) summaries.delete(summaries.keys().next().value)
    summaries.set(key, { signal: structuredClone(signal), time: start })
  }
  return signal
}
