/**
 * 操作表：面板路由与 agent 工具共用同一套动作。
 *
 * 放在这里的好处是“能做什么”只有一个定义：新增动作时工具枚举、参数校验、
 * 中文摘要三处不会各写一遍再对不上。
 */
import { HubError, messageOf } from './errors.js'

/** 从请求体里取技能名：既支持 names 数组，也支持单个 name。 */
function namesFrom(body, { required = '' } = {}) {
  const source = Array.isArray(body.names)
    ? body.names
    : (typeof body.name === 'string' && body.name !== '' ? [body.name] : [])
  const names = [...new Set(source
    .map((name) => String(name).trim())
    .filter((name) => name !== ''))]
  if (required !== '' && names.length === 0) throw new HubError(required)
  return names
}

/** 单名动作的必填校验。 */
function requireName(body) {
  if (typeof body.name !== 'string' || body.name.trim() === '') {
    throw new HubError('这个操作需要一个技能名（name）')
  }
  return body.name.trim()
}

const handlers = {
  list: (hub) => hub.snapshot(),
  install: (hub, body) => hub.install(namesFrom(body, { required: 'install 需要一个或一组技能名' })),
  installRecommended: (hub) => hub.installRecommended(),
  update: (hub, body) => hub.update(namesFrom(body)),
  enable: (hub, body) => hub.toggle(requireName(body), true),
  disable: (hub, body) => hub.toggle(requireName(body), false),
  remove: (hub, body) => hub.remove(requireName(body)),
  adopt: (hub, body) => hub.adopt(requireName(body)),
  preview: (hub, body) => hub.preview(requireName(body)),
  check: (hub) => hub.check(),
  conflicts: (hub) => hub.conflicts(),
  probe: (hub) => hub.probeMirrors(),
  autoUpdate: (hub, body) => {
    // 这里必须显式给布尔值：工具的参数不是必填，缺省时静默关闭会改掉用户设置。
    if (typeof body.enabled !== 'boolean') throw new HubError('autoUpdate 需要 enabled 布尔值')
    return hub.setAutoUpdate(body.enabled)
  },
}

/** 全部动作名，供工具的参数枚举使用。 */
export const ACTION_NAMES = Object.freeze(Object.keys(handlers))

/**
 * 执行一个动作。未知动作与参数缺失都抛 HubError，路由会转成 400。
 * @param {object} hub
 * @param {string} action
 * @param {Record<string, unknown>} [body]
 */
export async function runAction(hub, action, body = {}) {
  const handler = Object.hasOwn(handlers, action) ? handlers[action] : undefined
  if (handler === undefined) throw new HubError(`未知操作：${action === '' ? '(空)' : action}`)
  if (hub === null || typeof hub !== 'object' || typeof hub.snapshot !== 'function') {
    throw new HubError('技能仓库未初始化')
  }
  return handler(hub, body)
}

/** 把一次操作的结果写成一句给 agent 看的中文摘要。 */
export function summarize(action, result) {
  const list = (value) => (Array.isArray(value) ? value : [])
  switch (action) {
    case 'list': {
      const rows = list(result?.skills)
      const installed = rows.filter((row) => row.installed && row.managed)
      const enabled = rows.filter((row) => row.enabled)
      const updatable = rows.filter((row) => row.updateAvailable)
      const conflicted = rows.filter((row) => row.conflict !== null && row.conflict !== undefined)
      let text = `共 ${rows.length} 个技能；已安装 ${installed.length}，启用 ${enabled.length}，可更新 ${updatable.length}，同名冲突 ${conflicted.length}。`
      if (enabled.length > 0) text += `\n启用中：${enabled.map((row) => row.name).join(', ')}`
      if (conflicted.length > 0) text += `\n冲突：${conflicted.map((row) => row.name).join(', ')}`
      return text
    }
    case 'install':
    case 'update':
    case 'installRecommended': {
      const done = list(result?.installed)
      const failed = list(result?.failed)
      const warnings = list(result?.warnings)
      const skipped = list(result?.skipped)
      const verb = action === 'install' ? '安装' : action === 'update' ? '更新' : '安装推荐技能'
      let text = `${verb} ${action === 'installRecommended' ? '完成 ' : ''}${done.length} 个`
      if (failed.length > 0) {
        text += `，失败 ${failed.length}：${failed.map((item) => `${item.name}（${item.error}）`).join('；')}`
      }
      if (skipped.length > 0) {
        text += `，跳过 ${skipped.length}：${skipped.map((item) => `${item.name}（${item.reason}）`).join('；')}`
      }
      text += '。'
      if (warnings.length > 0) text += `\n名称冲突提醒：${warnings.map((item) => item.summary).join('；')}`
      return text
    }
    case 'probe': {
      const fastest = String(result?.label ?? '')
      const names = list(result?.candidates)
      if (result?.mode === 'off') return '加速地址已关闭，只走直连。'
      return `测速完成，当前使用：${fastest || '无可用地址'}${names.length > 0 ? `\n候选顺序：${names.join(' → ')}` : ''}`
    }
    case 'conflicts': {
      const found = list(result?.conflicts)
      if (found.length === 0) return '没有检测到与本地技能同名的冲突。'
      return `检测到 ${found.length} 个同名冲突：\n${found.map((item) => `- ${item.summary}`).join('\n')}`
    }
    case 'enable':
      return '已启用。'
    case 'disable':
      return '已停用。'
    case 'remove':
      return '已卸载。'
    case 'adopt':
      return '已接管。'
    case 'check': {
      const sha = String(result?.sha ?? '').slice(0, 7)
      if (result?.firstCheck) return `已建立基线（${sha || '未知'}）`
      return result?.changed ? `有更新：${sha}` : `已是最新（${sha || '未知'}）`
    }
    case 'preview': {
      const where = result?.where === 'store' ? '已停用目录' : '技能目录'
      const tail = result?.truncated ? '\n\n（内容超过 400 KB，已截断）' : ''
      return `预览 ${result?.name}（${where}，${result?.bytes ?? 0} 字节）\n\n${String(result?.text ?? '')}${tail}`
    }
    case 'autoUpdate':
      return result?.autoUpdate ? '自动更新已打开。' : '自动更新已关闭。'
    default:
      return '完成。'
  }
}

/** 便于工具层在失败时也给出可读文案。 */
export function failureSummary(action, error) {
  return `${action === '' ? '操作' : action} 失败：${messageOf(error)}`
}
