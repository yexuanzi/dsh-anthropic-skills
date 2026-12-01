/**
 * Agent 工具：把同一套动作暴露给模型。
 *
 * 工具是“无界面环境下的唯一入口”，所以描述里要写清副作用（挪目录、删目录）、
 * 生效方式（DSH 热加载技能目录，不用重启）以及名字来源（必须在目录里）。
 * 失败一律转成 { ok: false, summary }，不把异常抛给调用方。
 */
import { ACTION_NAMES, failureSummary, runAction, summarize } from './actions.js'
import { messageOf } from './errors.js'

export const TOOL_NAME = 'anthropic_skills'

const DESCRIPTION = [
  '管理用户技能库（默认来源 anthropics/skills）：list、install、installRecommended、remove、enable、disable、update、check、preview、adopt、autoUpdate、conflicts、probe。',
  'Manage the user skill library: list, install, installRecommended, remove, enable, disable, update, check, preview, adopt, autoUpdate, conflicts, probe.',
  '安装会下载来源仓库一次，只把选中的技能目录拷进 DSH 技能目录；enable/disable 通过移动目录实现，DSH 会热加载，不需要重启。',
  'GitHub 连不上时会自动探测并改用可用的加速地址；probe 可以手动重新测速。',
  'installRecommended 一次装好所有评级为「推荐」且还没安装的技能。',
  'update 不带 names 时更新全部已安装技能；check 只比对远程 commit，不改本地文件。',
  'conflicts 按技能名与本地已有技能（插件自带、其他目录、未托管目录）比对，报告同名冲突。',
].join('\n')

/** 工具参数声明；枚举与 actions.js 保持同一个来源，避免两边漂移。 */
const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTION_NAMES],
      description: '要执行的操作',
    },
    name: { type: 'string', description: '单个技能名，例如 pdf、canvas-design' },
    names: { type: 'array', items: { type: 'string' }, description: '多个技能名，用于批量安装或更新' },
    enabled: { type: 'boolean', description: '仅 autoUpdate 使用：打开或关闭自动更新' },
  },
  required: ['action'],
  additionalProperties: false,
}

/** 工具返回值只要求两个字段：是否成功、一句人话摘要。 */
const OUTPUT = {
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
    required: ['ok', 'summary'],
    additionalProperties: false,
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
}

/**
 * 注册工具；tools 服务不可用时只记一条警告，插件其余部分照常工作。
 * @param {object} ctx
 * @param {{ hub: object, logger?: Console }} options
 */
export function registerTool(ctx, { hub, logger = console } = {}) {
  const tools = (() => {
    try {
      return ctx.get?.('tools') ?? ctx.tools
    } catch {
      return undefined
    }
  })()

  if (tools === undefined || tools === null || typeof tools.register !== 'function') {
    logger?.warn?.('anthropic-skills: tools 服务不可用，anthropic_skills 工具未注册')
    return () => {}
  }

  let dispose
  try {
    dispose = tools.register({
      name: TOOL_NAME,
      description: DESCRIPTION,
      parameters: PARAMETERS,
      output: OUTPUT,
      async execute(args) {
        const action = typeof args?.action === 'string' ? args.action : ''
        try {
          const result = await runAction(hub, action, args ?? {})
          return { ok: true, summary: summarize(action, result) }
        } catch (error) {
          logger?.warn?.(`anthropic-skills: 工具调用 ${action} 失败：${messageOf(error)}`)
          return { ok: false, summary: failureSummary(action, error) }
        }
      },
    })
  } catch (error) {
    logger?.error?.(`anthropic-skills: 注册工具失败：${messageOf(error)}`)
    return () => {}
  }

  return () => {
    try {
      if (typeof dispose === 'function') dispose()
      else if (typeof dispose?.dispose === 'function') dispose.dispose()
    } catch (error) {
      logger?.warn?.(`anthropic-skills: 注销工具失败：${messageOf(error)}`)
    }
  }
}
