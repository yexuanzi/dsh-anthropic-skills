/**
 * 本地技能清单与同名冲突判定。
 *
 * 冲突检测的意义：DSH 按技能名做路由，装进来的技能如果和本地已有的重名，
 * 两者只有一个能被触发，而且从界面上看不出原因。所以安装前要把“这个名字
 * 本地已经有人用了”讲清楚。
 *
 * 清单来自三个地方，合并去重：
 * 1. 运行中的 Harness 技能注册表（插件自带的 office-*、其他技能目录等）；
 * 2. 插件自己的 skillsRoot 与 storeRoot 下的真实目录；
 * 3. 同一目录里手工放进去、不由本插件安装的目录（未托管，算冲突）。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isInside } from './fs.js'

/** 名字归一化：忽略大小写，`_` 视作 `-`，这样 `Canvas_Design` 与 `canvas-design` 能对上。 */
export function normalizeSkillName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/_/g, '-')
}

/** 冲突来源的可读描述，直接用在一行提示里。 */
function describeSource(item) {
  if (item.origin === 'directory') return '技能目录里已有一个未托管的同名目录'
  if (item.provider === 'filesystem') {
    return item.path === '' ? '文件系统里另有同名技能' : `文件系统另一处已有同名技能（${item.path}）`
  }
  const provider = item.provider === '' || item.provider === 'unknown' ? '其他插件' : item.provider
  return `${provider} 已提供同名技能`
}

/**
 * @param {{
 *   paths: { skillsRoot: string, storeRoot: string },
 *   logger?: Console,
 *   listAvailable?: () => Promise<unknown[]>,
 *   ttlMs?: number,
 * }} options
 */
export function createInventory({ paths, logger = console, listAvailable, ttlMs = 15_000 }) {
  /** @type {{ at: number, value: Map<string, object[]> } | undefined} */
  let cache
  /** 进行中的扫描；并发调用复用它，避免同一时刻做两遍目录遍历。 */
  let inFlight
  /** 清单对象 → 它的扫描时间。用 WeakMap 让时间戳跟着具体快照走，而不是跟着全局缓存。 */
  const stamps = new WeakMap()
  // 面板每 20 秒轮询一次，清单也只需要这个量级的实时性；强制刷新走 force。
  let cachedAt = 0

  async function collect() {
    const byName = new Map()
    const seen = new Set()

    const add = (entry) => {
      const key = normalizeSkillName(entry.name)
      if (key === '') return
      // 同一身份可能同时出现在注册表和目录扫描里，按“名字 + 路径 + 提供方”去重。
      const identity = [key, entry.path ?? '', entry.provider ?? '', entry.origin ?? ''].join('\u0000')
      if (seen.has(identity)) return
      seen.add(identity)
      const list = byName.get(key) ?? []
      list.push(entry)
      byName.set(key, list)
    }

    if (typeof listAvailable === 'function') {
      try {
        const available = await listAvailable()
        for (const item of Array.isArray(available) ? available : []) {
          if (item === null || typeof item !== 'object' || typeof item.name !== 'string') continue
          // 注册表给的 path 通常是 SKILL.md 本身；resourceBase 才是目录。
          // 冲突提示里给人看目录更有用，所以优先取目录，再把文件路径留作补充。
          const base = item.resourceBase
          const directory = base !== null && typeof base === 'object'
            && base.kind === 'directory' && typeof base.path === 'string'
            ? base.path
            : ''
          add({
            name: item.name,
            provider: typeof item.provider === 'string' ? item.provider : 'unknown',
            source: typeof item.source === 'string' ? item.source : '',
            path: directory !== '' ? directory : (typeof item.path === 'string' ? item.path : ''),
            file: typeof item.path === 'string' ? item.path : '',
            origin: 'registry',
          })
        }
      } catch (error) {
        // 注册表读不到不是致命问题：目录扫描仍然能给出大部分冲突。
        logger?.warn?.(`anthropic-skills: 读取技能注册表失败：${error?.message ?? error}`)
      }
    }

    for (const root of [paths.skillsRoot, paths.storeRoot]) {
      let entries
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        add({
          name: entry.name,
          provider: 'filesystem',
          source: 'directory',
          path: join(root, entry.name),
          origin: 'directory',
        })
      }
    }

    return byName
  }

  /** 扫描（默认 15 秒内复用）；force 用于安装前与用户点“检测冲突”。 */
  async function scan({ force = false } = {}) {
    if (!force && cache !== undefined && Date.now() - cachedAt < ttlMs) return cache
    // 并发调用共用同一次收集：面板轮询与写操作同时触发时不会重复扫两遍。
    if (inFlight !== undefined) return inFlight
    inFlight = collect()
      .then((value) => {
        const at = Date.now()
        stamps.set(value, at)
        cache = value
        cachedAt = at
        return value
      })
      .finally(() => { inFlight = undefined })
    return inFlight
  }

  function invalidate() {
    cache = undefined
    cachedAt = 0
  }

  function describe(entry, item) {
    const label = item.exact ? entry.name : `${entry.name}（来源写法 ${item.name}）`
    return `${label}：${describeSource(item)}`
  }

  /**
   * 某个目录条目对应的所有冲突。
   * 判定规则：同名（归一化后）的本地技能，只要不是本插件当前管理的这一份，就算冲突。
   * 本插件装的那份不算，否则每次都会自我报警。
   * @param {object} entry 目录条目
   * @param {object} state 记账状态
   * @param {Map<string, object[]>} [scanned] 显式传入的清单，保证同一份快照内数据同源
   */
  function conflictsFor(entry, state, scanned) {
    const source = scanned ?? cache
    const found = source?.get(normalizeSkillName(entry.name)) ?? []
    const record = state?.skills?.[entry.name]
    const conflicts = []
    for (const item of found) {
      const ownCopy = isInside(paths.skillsRoot, item.path) || isInside(paths.storeRoot, item.path)
      if (ownCopy) {
        // 目录在自家根里，但不是本插件安装的：用户手工放进去的同名目录，仍然是冲突。
        if (item.origin === 'directory' && record?.installed !== true) {
          conflicts.push({ ...item, exact: item.name === entry.name })
        }
        continue
      }
      conflicts.push({ ...item, exact: item.name === entry.name })
    }
    return conflicts
  }

  /** 传入某次扫描结果，返回那次扫描的时间；不传则退回最近一次。 */
  function scannedAt(scanned) {
    if (scanned !== undefined && stamps.has(scanned)) return stamps.get(scanned)
    return cachedAt
  }

  return { scan, invalidate, describe, conflictsFor, normalizeSkillName, scannedAt }
}
