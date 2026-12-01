/**
 * 面板用的两条同源 JSON 路由。
 *
 * 只做传输层的事：方法/内容类型/体积校验、跨站与 DNS rebinding 防护、错误映射。
 * 具体动作全部交给 actions.js，避免 HTTP 细节渗进业务代码。
 */
import { runAction } from './actions.js'
import { HubError, messageOf, statusOf } from './errors.js'

export const ROUTE_STATE = '/anthropic-skills/state'
export const ROUTE_ACTION = '/anthropic-skills/action'

/** 请求体上限：动作最多带一组技能名，64 KB 绰绰有余。 */
const MAX_BODY_BYTES = 64 * 1024

/** 读取请求体的总时限，防止半截请求一直占着连接。 */
const BODY_TIMEOUT_MS = 15_000

/** 从 Cordis 上下文里安全取服务；服务缺失不应该让整个 handler 抛错。 */
function service(ctx, name) {
  try {
    const value = ctx.get?.(name)
    return value ?? ctx[name]
  } catch {
    return undefined
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded === true || res.destroyed === true) return
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

function sendEmpty(res, status, headers = {}) {
  if (res.writableEnded === true || res.destroyed === true) return
  res.statusCode = status
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  res.end()
}

/**
 * 同源校验：connection 服务会拒绝 DNS rebinding 与跨站请求。
 * 服务不存在时保守放行（本地桌面环境下仍是回环地址），存在时严格按它的判断。
 */
function createRejectionGuard(ctx) {
  const connection = service(ctx, 'connection')
  return (req, res) => {
    if (connection === undefined || connection === null || typeof connection.requestRejection !== 'function') {
      return false
    }
    let code
    try {
      code = connection.requestRejection(req)
    } catch {
      return false
    }
    if (code === undefined || code === null || code === false) return false
    res.statusCode = typeof code === 'number' ? code : 403
    res.end()
    return true
  }
}

/** 读完并解析 JSON 请求体；空体视为 {}，这样从不带参数的检查操作也能用。 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  const timer = setTimeout(() => req.destroy(new Error('读取请求体超时')), BODY_TIMEOUT_MS)
  try {
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // 超出上限后不再累积，把剩下的数据读掉，好让 413 能正常写回。
        req.resume()
        throw new HubError('请求体过大（上限 64 KB）', { status: 413 })
      }
      chunks.push(chunk)
    }
  } finally {
    clearTimeout(timer)
  }
  if (size === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HubError('请求体不是合法 JSON')
  }
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

async function handleState(req, res, { hub, guard, logger }) {
  if (guard(req, res)) return
  if (req.method !== 'GET') {
    sendEmpty(res, 405, { allow: 'GET' })
    return
  }
  try {
    sendJson(res, 200, await hub.snapshot())
  } catch (error) {
    logger?.warn?.(`anthropic-skills: 读取状态失败：${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: `读取技能状态失败：${messageOf(error)}` })
  }
}

async function handleAction(req, res, { hub, guard, logger }) {
  if (guard(req, res)) return
  if (req.method !== 'POST') {
    sendEmpty(res, 405, { allow: 'POST' })
    return
  }
  const type = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') {
    sendJson(res, 415, { ok: false, error: '请求内容必须是 application/json' })
    return
  }

  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, statusOf(error), { ok: false, error: messageOf(error) })
    return
  }

  const action = typeof body.action === 'string' ? body.action : ''
  try {
    const result = await runAction(hub, action, body)
    sendJson(res, 200, { ok: true, result })
  } catch (error) {
    const status = statusOf(error)
    // 5xx 才算插件自己的问题；4xx/429 是用户或上游可以做点什么的情况。
    if (status >= 500) {
      logger?.error?.(`anthropic-skills: ${action || '未知操作'} 失败：${messageOf(error)}`)
    } else {
      logger?.warn?.(`anthropic-skills: ${action || '未知操作'} 未完成：${messageOf(error)}`)
    }
    sendJson(res, status, { ok: false, error: messageOf(error) })
  }
}

/**
 * 注册两条路由；返回的函数用来注销，index.js 会把它交给 ctx.effect。
 * @param {object} ctx Cordis 上下文（需要 webServer 服务）
 */
export function registerRoutes(ctx, { hub, logger = console } = {}) {
  const guard = createRejectionGuard(ctx)
  const webServer = service(ctx, 'webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    logger?.warn?.('anthropic-skills: webServer 服务不可用，设置面板路由未注册')
    return () => {}
  }

  const register = (path, handler) => webServer.register({ kind: 'exact', path, handler })
  const disposers = [
    register(ROUTE_STATE, (req, res) => handleState(req, res, { hub, guard, logger })),
    register(ROUTE_ACTION, (req, res) => handleAction(req, res, { hub, guard, logger })),
  ].filter(Boolean)

  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
        else if (typeof dispose?.dispose === 'function') dispose.dispose()
      } catch (error) {
        logger?.warn?.(`anthropic-skills: 注销路由失败：${messageOf(error)}`)
      }
    }
  }
}
