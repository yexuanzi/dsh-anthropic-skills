/**
 * Host half of the skills hub.
 *
 * Exposes three things: same-origin JSON routes for the Settings panel, an
 * agent tool for the same operations, and a timer that refreshes installed
 * skills when the source repository moves.
 */
import { createHub, defaultPaths } from './lib/store.js'
import { CATALOG } from './lib/catalog.js'

export const name = 'anthropic-skills'
export const inject = ['webServer', 'connection', 'tools']

const ROUTE_STATE = '/anthropic-skills/state'
const ROUTE_ACTION = '/anthropic-skills/action'
const MAX_BODY_BYTES = 64 * 1024

function normalizeConfig(raw = {}) {
  const hours = Number(raw.checkIntervalHours)
  return {
    autoUpdate: raw.autoUpdate !== false,
    checkIntervalHours: Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 6,
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      throw new Error('请求体过大')
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

function namesFrom(body) {
  if (Array.isArray(body.names) && body.names.length > 0) return body.names.map(String)
  if (typeof body.name === 'string' && body.name !== '') return [body.name]
  return []
}

/** One entry point for both the panel and the tool. */
async function runAction(hub, action, body) {
  switch (action) {
    case 'list': return hub.snapshot()
    case 'install': {
      const names = namesFrom(body)
      if (names.length === 0) throw new Error('install 需要一个或一组技能名')
      return hub.install(names)
    }
    case 'update': {
      const names = namesFrom(body)
      return hub.update(names.length > 0 ? names : undefined)
    }
    case 'enable': return hub.toggle(String(body.name), true)
    case 'disable': return hub.toggle(String(body.name), false)
    case 'remove': return hub.remove(String(body.name))
    case 'adopt': return hub.adopt(String(body.name))
    case 'check': return hub.check()
    case 'conflicts': return hub.conflicts()
    case 'preview': return hub.preview(String(body.name))
    case 'autoUpdate': return hub.setAutoUpdate(Boolean(body.enabled))
    default: throw new Error(`未知操作：${String(action)}`)
  }
}

export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const logger = ctx.logger ?? console

  /**
   * The running Harness's own skill catalog, so conflicts are detected against
   * what this profile actually offers (plugin-provided skills such as
   * `office-*`, other filesystem roots, project-level skills) rather than a
   * hardcoded list. Absent service → the store still scans directories.
   */
  const listAvailable = async () => {
    let service
    try {
      service = ctx.get?.('skills')
    } catch {
      return []
    }
    if (service === undefined || service === null || typeof service.list !== 'function') return []
    const cwd = typeof ctx.get === 'function' ? ctx.get('workingDirectory')?.cwd ?? undefined : undefined
    const options = cwd === undefined ? {} : { cwd }
    try {
      const list = await service.list(options)
      return Array.isArray(list) ? list : []
    } catch {
      return await service.list({})
    }
  }

  const hub = createHub({ config, logger, listAvailable })

  const connection = () => {
    try {
      return ctx.get?.('connection') ?? ctx.connection ?? undefined
    } catch {
      return undefined
    }
  }

  /** The connection service defeats DNS rebinding and cross-site calls. */
  const rejected = (req, res) => {
    const service = connection()
    if (service === undefined || typeof service.requestRejection !== 'function') return false
    let code
    try { code = service.requestRejection(req) } catch { return false }
    if (code === undefined || code === null) return false
    res.statusCode = code
    res.end()
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_STATE,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('allow', 'GET')
        res.end()
        return
      }
      try {
        sendJson(res, 200, await hub.snapshot())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      }
    },
  }), `anthropic-skills: GET ${ROUTE_STATE}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_ACTION,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'POST')
        res.end()
        return
      }
      const type = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') {
        sendJson(res, 415, { ok: false, error: '内容类型必须是 application/json' })
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message })
        return
      }
      try {
        const result = await runAction(hub, String(body.action ?? ''), body)
        sendJson(res, 200, { ok: true, result })
      } catch (error) {
        logger.warn?.(`anthropic-skills: ${body.action} 失败：${error?.message ?? error}`)
        sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
      }
    },
  }), `anthropic-skills: POST ${ROUTE_ACTION}`)

  const tools = ctx.get?.('tools')
  if (tools?.register) {
    tools.register({
      name: 'anthropic_skills',
      description: [
        '管理用户技能库（默认来源 anthropics/skills）：列出、安装、卸载、启用、停用、检查更新、更新、预览、冲突检测。',
        'Manage the user skill library: list, install, remove, enable, disable, check, update, preview, conflicts.',
        '启用/停用通过移动目录实现，DSH 会热加载技能目录，不需要重启。',
        'conflicts：按技能名与本地已安装技能（含插件自带、其他目录、未托管目录）比对，报告同名冲突。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'install', 'remove', 'enable', 'disable', 'update', 'check', 'preview', 'adopt', 'autoUpdate', 'conflicts'],
            description: '要执行的操作',
          },
          name: { type: 'string', description: '单个技能名，例如 pdf、canvas-design' },
          names: { type: 'array', items: { type: 'string' }, description: '多个技能名，用于批量安装或更新' },
          enabled: { type: 'boolean', description: '仅 autoUpdate 使用：打开或关闭自动更新' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
          required: ['ok', 'summary'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      async execute(args) {
        const action = String(args.action ?? '')
        try {
          const result = await runAction(hub, action, args)
          return { ok: true, summary: summarize(action, result) }
        } catch (error) {
          return { ok: false, summary: `${action} 失败：${error?.message ?? error}` }
        }
      },
    })
  } else {
    logger.warn?.('anthropic-skills: tools 服务不可用，anthropic_skills 工具未注册')
  }

  const intervalMs = config.checkIntervalHours * 60 * 60 * 1000
  let timer
  let firstTimer
  const tick = async () => {
    try {
      const outcome = await hub.autoUpdateTick()
      if (Array.isArray(outcome.updated) && outcome.updated.length > 0) {
        logger.info?.(`anthropic-skills: 自动更新完成 ${outcome.updated.join(', ')}`)
      }
    } catch (error) {
      logger.warn?.(`anthropic-skills: 自动更新检查失败：${error?.message ?? error}`)
    }
  }
  if (hub.source !== undefined) {
    timer = setInterval(tick, intervalMs)
    timer.unref?.()
    firstTimer = setTimeout(tick, 20_000)
    firstTimer.unref?.()
  }
  ctx.effect(() => () => {
    if (timer) clearInterval(timer)
    if (firstTimer) clearTimeout(firstTimer)
  })

  const paths = defaultPaths()
  logger.info?.(`anthropic-skills: 已启动，技能目录 ${paths.skillsRoot}，来源 ${hub.source.label}@${hub.source.ref}，自动更新 ${config.autoUpdate ? `每 ${config.checkIntervalHours} 小时` : '关'}`)
}

function summarize(action, result) {
  const counts = (value) => {
    const list = Array.isArray(value) ? value : []
    return `${list.length} 个`
  }
  switch (action) {
    case 'list': {
      const rows = result?.skills ?? []
      const installed = rows.filter((row) => row.installed && !row.unmanaged)
      const enabled = rows.filter((row) => row.enabled)
      const updatable = rows.filter((row) => row.updateAvailable)
      const conflicted = rows.filter((row) => row.conflict !== null && row.conflict !== undefined)
      return `共 ${rows.length} 个技能；已安装 ${installed.length}，启用 ${enabled.length}，可更新 ${updatable.length}，同名冲突 ${conflicted.length}。`
        + (enabled.length > 0 ? `\n启用中：${enabled.map((row) => row.name).join(', ')}` : '')
        + (conflicted.length > 0 ? `\n冲突：${conflicted.map((row) => row.name).join(', ')}` : '')
    }
    case 'install':
    case 'update': {
      const done = counts(result?.installed)
      const failed = result?.failed ?? []
      const warnings = result?.warnings ?? []
      return `${action === 'install' ? '安装' : '更新'} ${done}${failed.length > 0 ? `，失败 ${failed.length}：${failed.map((item) => `${item.name}（${item.error}）`).join('；')}` : ''}。`
        + (warnings.length > 0 ? `\n名称冲突提醒：${warnings.map((item) => item.summary).join('；')}` : '')
    }
    case 'conflicts': {
      const list = result?.conflicts ?? []
      if (list.length === 0) return '没有检测到与本地技能同名的冲突。'
      return `检测到 ${list.length} 个同名冲突：\n` + list.map((item) => `- ${item.summary}`).join('\n')
    }
    case 'enable': return '已启用。'
    case 'disable': return '已停用。'
    case 'remove': return '已卸载。'
    case 'adopt': return '已接管。'
    case 'check': return result?.changed ? `有更新：${String(result.sha).slice(0, 7)}` : `已是最新（${String(result?.sha ?? '').slice(0, 7) || '未知'}）`
    case 'preview': return `预览 ${result?.name}（${result?.where === 'store' ? '已停用目录' : '技能目录'}，${result?.bytes ?? 0} 字节）\n\n${String(result?.text ?? '').slice(0, 4000)}`
    case 'autoUpdate': return result?.autoUpdate ? '自动更新已打开。' : '自动更新已关闭。'
    default: return '完成。'
  }
}
