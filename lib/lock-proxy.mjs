// Zero-dependency local HTTP Lock Proxy for zero-context model & reasoning-effort pinning.
// Binds strictly to loopback (127.0.0.1), force-rewrites outbound `model` and reasoning effort
// without touching prompt/messages/system/tools (0 bytes of context impact), and streams SSE responses.
// Never logs, stores, or echoes Authorization headers, API keys, prompts, or responses.

import http from 'node:http'
import https from 'node:https'

const VALID_PROTOCOLS = ['openai-responses', 'openai-chat', 'anthropic', 'auto']
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function detectProtocol(pathname, body, configuredProtocol) {
  if (configuredProtocol && configuredProtocol !== 'auto') return configuredProtocol
  const p = String(pathname || '').toLowerCase()
  if (p.includes('/messages')) return 'anthropic'
  if (p.includes('/chat/completions')) return 'openai-chat'
  if (p.includes('/responses')) return 'openai-responses'
  if (isPlainObject(body?.reasoning) || Array.isArray(body?.input)) return 'openai-responses'
  if (body?.anthropic_version || isPlainObject(body?.thinking)) return 'anthropic'
  return 'openai-chat'
}

/**
 * Purely rewrite `model` and reasoning effort on an outbound API JSON payload.
 * Leaves `messages`, `input`, `instructions`, `system`, and `tools` completely untouched.
 */
export function rewriteRequestBody(body, { model, effort = 'high', protocol = 'auto', pathname = '' } = {}) {
  if (!isPlainObject(body)) return { rewritten: false, body }
  if (!Object.hasOwn(body, 'model')) return { rewritten: false, body }

  const next = { ...body, model }
  const resolvedProtocol = detectProtocol(pathname, body, protocol)

  if (effort) {
    if (resolvedProtocol === 'openai-responses') {
      const existingReasoning = isPlainObject(body.reasoning) ? body.reasoning : {}
      next.reasoning = { ...existingReasoning, effort }
    } else if (resolvedProtocol === 'anthropic') {
      const mappedEffort = effort === 'xhigh' ? 'max' : effort
      next.thinking = { type: 'adaptive' }
      const existingOut = isPlainObject(body.output_config) ? body.output_config : {}
      next.output_config = { ...existingOut, effort: mappedEffort }
    } else {
      const mappedEffort = effort === 'xhigh' ? 'high' : effort
      next.reasoning_effort = mappedEffort
    }
  }

  return { rewritten: true, protocol: resolvedProtocol, body: next }
}

/**
 * Create a local loopback HTTP proxy that pins every outbound LLM request to a single locked model & effort.
 */
export function createLockProxy({
  upstream,
  model,
  effort = 'high',
  protocol = 'auto',
  host = '127.0.0.1',
  port = 0,
} = {}) {
  if (typeof upstream !== 'string' || !upstream.trim()) {
    throw new TypeError('upstream URL is required (e.g. https://api.openai.com)')
  }
  let upstreamUrl
  try {
    upstreamUrl = new URL(upstream.trim())
  } catch {
    throw new TypeError('Invalid upstream URL')
  }
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    throw new TypeError('upstream URL must use http: or https:')
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new TypeError('model is required')
  }
  if (effort !== null && effort !== undefined && !VALID_EFFORTS.includes(effort)) {
    throw new TypeError(`effort must be one of: ${VALID_EFFORTS.join(', ')}`)
  }
  if (!VALID_PROTOCOLS.includes(protocol)) {
    throw new TypeError(`protocol must be one of: ${VALID_PROTOCOLS.join(', ')}`)
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new TypeError('Lock proxy only binds to loopback addresses (127.0.0.1 / localhost / ::1)')
  }

  const lockedModel = model.trim()
  const stats = {
    rewrittenRequests: 0,
    passthroughRequests: 0,
    startedAt: new Date().toISOString(),
  }

  const transport = upstreamUrl.protocol === 'https:' ? https : http

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}`)

    if (req.method === 'GET' && reqUrl.pathname === '/__amr/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        status: 'ok',
        locked: true,
        model: lockedModel,
        effort,
        protocol,
        upstreamHost: null,
        ...stats,
      }))
      return
    }

    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks)
      const contentType = String(req.headers['content-type'] || '').toLowerCase()
      let outboundBuf = rawBuf
      let didRewrite = false

      if (req.method === 'POST' && rawBuf.length > 0 && contentType.includes('application/json')) {
        try {
          const parsed = JSON.parse(rawBuf.toString('utf8'))
          const result = rewriteRequestBody(parsed, {
            model: lockedModel,
            effort,
            protocol,
            pathname: reqUrl.pathname,
          })
          if (result.rewritten) {
            outboundBuf = Buffer.from(JSON.stringify(result.body), 'utf8')
            didRewrite = true
            stats.rewrittenRequests++
          } else {
            stats.passthroughRequests++
          }
        } catch {
          stats.passthroughRequests++
        }
      } else {
        stats.passthroughRequests++
      }

      // Build upstream target URL preserving any base path on upstream
      const basePath = upstreamUrl.pathname.replace(/\/+$/, '')
      const targetPath = `${basePath}${reqUrl.pathname}${reqUrl.search}`
      const headers = { ...req.headers, host: upstreamUrl.host }
      delete headers['content-length']
      delete headers['transfer-encoding']
      if (outboundBuf.length > 0) {
        headers['content-length'] = String(outboundBuf.length)
      }

      const upstreamReq = transport.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: targetPath,
          headers,
        },
        (upstreamRes) => {
          const respHeaders = { ...upstreamRes.headers }
          if (didRewrite) respHeaders['x-amr-locked-model'] = lockedModel
          res.writeHead(upstreamRes.statusCode || 502, respHeaders)
          upstreamRes.pipe(res)
        },
      )

      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'Upstream connection failed' }))
        } else {
          res.end()
        }
      })

      if (outboundBuf.length > 0) upstreamReq.write(outboundBuf)
      upstreamReq.end()
    })
  })

  return {
    server,
    stats,
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(port, host, () => {
          const addr = server.address()
          resolveListen({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
            model: lockedModel,
            effort,
            protocol,
          })
        })
      })
    },
    close() {
      return new Promise((resolveClose) => server.close(() => resolveClose()))
    },
  }
}
