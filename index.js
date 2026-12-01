/**
 * dsh-anthropic-skills 的 Host 入口。
 *
 * 这一层只做装配：读配置、建仓库、挂路由、挂工具、起定时器。
 * 任何业务判断都在 lib/ 里，方便单独测试，也避免入口文件越写越厚。
 *
 * 对外提供三样东西：
 * - 设置面板用的两条同源 JSON 路由（lib/routes.js）；
 * - 给 agent 用的 `anthropic_skills` 工具（lib/tool.js）；
 * - 定时检查来源仓库并更新已安装技能的调度器（lib/scheduler.js）。
 */
import { createHub } from './lib/hub.js'
import { registerRoutes } from './lib/routes.js'
import { createScheduler } from './lib/scheduler.js'
import { registerTool } from './lib/tool.js'

export const name = 'anthropic-skills'
export const inject = ['webServer', 'connection', 'tools']

/** 检查间隔的默认值与允许范围（小时）：1 小时到 7 天。 */
const DEFAULT_INTERVAL_HOURS = 6
const MIN_INTERVAL_HOURS = 1
const MAX_INTERVAL_HOURS = 168

/** 首次检查延后 20 秒，让页面先加载完，也避开启动时的资源争抢。 */
const FIRST_CHECK_DELAY_MS = 20_000

/** 配置归一化：非法值回落到默认值，不因为一个错字让插件起不来。 */
function normalizeConfig(raw = {}) {
  const hours = Number(raw?.checkIntervalHours)
  return {
    autoUpdate: raw?.autoUpdate !== false,
    checkIntervalHours: Number.isFinite(hours)
      ? Math.min(MAX_INTERVAL_HOURS, Math.max(MIN_INTERVAL_HOURS, hours))
      : DEFAULT_INTERVAL_HOURS,
    ref: typeof raw?.ref === 'string' ? raw.ref.trim() : '',
    // 允许显式指定数据目录，主要给测试和绿色版部署用；默认交给 resolvePaths 推导。
    home: typeof raw?.home === 'string' ? raw.home : '',
    // 仅测试使用：false 表示不启动自动更新定时器。
    scheduler: raw?.scheduler === false ? false : true,
    // 仅测试使用：覆盖首次检查的延迟。
    firstDelayMs: Number.isFinite(Number(raw?.firstDelayMs)) ? Number(raw.firstDelayMs) : undefined,
  }
}

function service(ctx, name) {
  try {
    return ctx.get?.(name) ?? ctx[name]
  } catch {
    return undefined
  }
}

/**
 * 找出所有值得扫描的“项目目录”。
 *
 * `ctx.skills.list()` 只有在带 cwd 时才会额外扫描 `<项目>/.dsh/skills` 与
 * `<项目>/.agents/skills`（见 dsh-skill-filesystem 的 roots()），而不带 cwd 时
 * 只读用户级根。插件是 Host 级组件、没有属于自己的 agent，所以拿不到“当前会话”
 * 的目录，只能这样拼出一组候选：
 * 1. workingDirectory.defaultDirectory —— 部署的默认目录，最接近用户实际工作目录；
 * 2. process.cwd() —— Harness 的启动目录，绿色版直接双击启动时就是它；
 * 3. config.home —— 用户显式指定数据目录时，它的父目录常有项目级技能。
 * 全都拿不到时返回空数组，退化为“只扫用户级根”。
 */
function candidateProjectDirs(ctx, config = {}) {
  const found = new Set()
  const add = (value) => {
    if (typeof value === 'string' && value.trim() !== '') found.add(value)
  }
  add(service(ctx, 'workingDirectory')?.defaultDirectory)
  add(process.cwd())
  if (typeof config.home === 'string' && config.home !== '') add(config.home)
  return [...found]
}

/**
 * 包装 Harness 自己的技能注册表，供冲突检测使用。
 *
 * 每个候选目录各查一次，再合并去重：带 cwd 的一次拿到项目级技能，不带 cwd 的一次
 * 拿到用户级与插件注册的技能，两者都要，不能只留一个。读不到时返回空数组，
 * 冲突检测退化为“只看技能目录”，不影响主流程。
 */
function createSkillLister(ctx, config = {}) {
  const skills = service(ctx, 'skills')
  if (skills === undefined || skills === null || typeof skills.list !== 'function') {
    return async () => []
  }

  const query = async (options) => {
    try {
      const list = await skills.list(options)
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  return async () => {
    const dirs = candidateProjectDirs(ctx, config)
    const results = await Promise.all([query({}), ...dirs.map((cwd) => query({ cwd }))])
    const merged = []
    const seen = new Set()
    for (const item of results.flat()) {
      if (item === null || typeof item !== 'object') continue
      // 同一个技能会在多次查询里重复出现，按“名字 + 路径 + 提供方”去重。
      const key = [item.name ?? '', item.path ?? '', item.provider ?? ''].join('\u0000')
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
    return merged
  }
}

export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const logger = ctx?.logger ?? console

  const hub = createHub({
    config,
    logger,
    listAvailable: createSkillLister(ctx, config),
  })

  ctx.effect(() => registerRoutes(ctx, { hub, logger }), 'anthropic-skills: HTTP 路由')
  ctx.effect(() => registerTool(ctx, { hub, logger }), 'anthropic-skills: agent 工具')

  // scheduler: false 只给测试用：装配测试不该起一个会去联网的定时器。
  const scheduler = config.scheduler === false ? null : createScheduler({
    intervalMs: config.checkIntervalHours * 60 * 60 * 1000,
    firstDelayMs: config.firstDelayMs ?? FIRST_CHECK_DELAY_MS,
    logger,
    task: async () => {
      const outcome = await hub.autoUpdateTick()
      if (Array.isArray(outcome?.updated) && outcome.updated.length > 0) {
        logger.info?.(`anthropic-skills: 自动更新完成 ${outcome.updated.join(', ')}`)
      }
    },
  })
  if (scheduler !== null) ctx.effect(() => () => scheduler.stop(), 'anthropic-skills: 自动更新定时器')

  logger.info?.(
    `anthropic-skills: 已启动，技能目录 ${hub.paths.skillsRoot}，`
    + `来源 ${hub.source.label}@${hub.source.ref}，`
    + `自动更新 ${config.autoUpdate ? `每 ${config.checkIntervalHours} 小时` : '关（可在面板打开）'}`,
  )
}
