/**
 * state.json 的读写。
 *
 * 设计要点：
 * - 读一次后常驻内存，所有写操作都写回同一个对象，避免多处各自缓存导致互相覆盖；
 * - 写盘走原子替换（先临时文件再改名），崩溃不会留下半个 JSON；
 * - 读到损坏文件时把它改名留档，然后以空状态继续，插件不会因为一个坏文件永远起不来；
 * - 反序列化逐字段校验，不信任磁盘上的任何形状（用户可能手改过）。
 */
import { readFile, rename } from 'node:fs/promises'
import { SKILL_NAME_RE, isMissing, writeJsonAtomic } from './fs.js'
/** 当前状态文件版本；出现不兼容字段时递增，并在 normalizeState 里做迁移。 */
export const STATE_VERSION = 1

const toText = (value, fallback = '') => (typeof value === 'string' ? value : fallback)
const toCount = (value) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0)
const toTime = (value) => (Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)

/** 一份全新的空状态。 */
export function emptyState(autoUpdate = true) {
  return {
    version: STATE_VERSION,
    autoUpdate: autoUpdate !== false,
    remoteSha: '',
    checkedAt: 0,
    // 上次下载成功用的地址（'' = 直连）。记住它可以避免每次启动都重踩慢速直连。
    mirror: { id: '', label: '', checkedAt: 0 },
    skills: {},
  }
}

/** 加速地址记录：只认合法形状，其余回落成空。 */
function normalizeMirrorRecord(raw) {
  if (raw === null || typeof raw !== 'object') return { id: '', label: '', checkedAt: 0 }
  return {
    id: toText(raw.id),
    label: toText(raw.label),
    checkedAt: toTime(raw.checkedAt),
  }
}

/**
 * 把任意输入整理成合法状态。
 * @param {unknown} raw
 * @param {{ autoUpdate?: boolean }} [fallback] 文件里没有合法值时的默认开关
 */
export function normalizeState(raw, { autoUpdate = true } = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const state = emptyState(typeof source.autoUpdate === 'boolean' ? source.autoUpdate : autoUpdate)
  state.version = Number.isFinite(source.version) ? Math.trunc(source.version) : STATE_VERSION
  state.remoteSha = toText(source.remoteSha).toLowerCase()
  state.checkedAt = toTime(source.checkedAt)
  state.mirror = normalizeMirrorRecord(source.mirror)

  const skills = source.skills
  if (skills === null || typeof skills !== 'object') return state
  for (const [name, record] of Object.entries(skills)) {
    // 名字不合法、记录不是对象的条目直接丢弃；它们不可能是本插件写出的合法内容。
    if (!SKILL_NAME_RE.test(name)) continue
    if (record === null || typeof record !== 'object') continue
    state.skills[name] = {
      installed: record.installed === true,
      enabled: record.enabled !== false,
      sha: toText(record.sha).toLowerCase(),
      ref: toText(record.ref),
      source: toText(record.source),
      installedAt: toTime(record.installedAt),
      updatedAt: toTime(record.updatedAt),
      files: toCount(record.files),
      bytes: toCount(record.bytes),
    }
  }
  return state
}

/** 损坏文件改名留档；失败只记录日志，不阻断启动。 */
async function archiveBroken(path, logger) {
  const target = `${path}.broken-${Date.now()}`
  try {
    await rename(path, target)
    logger?.warn?.(`anthropic-skills: state.json 无法解析，已改名为 ${target} 并重建`)
  } catch (error) {
    logger?.warn?.(`anthropic-skills: state.json 无法解析且留档失败：${error?.message ?? error}`)
  }
}

/**
 * @param {{ statePath: string, logger?: Console, autoUpdate?: boolean }} options
 */
export function createStateStore({ statePath, logger = console, autoUpdate = true }) {
  let cache = null

  /** 依次尝试正式文件与写盘失败时留下的 .bak，取第一个能解析的。 */
  async function readFirstUsable() {
    const candidates = [statePath, `${statePath}.bak`]
    let lastError
    for (const candidate of candidates) {
      try {
        const text = await readFile(candidate, 'utf8')
        return { raw: JSON.parse(text), from: candidate }
      } catch (error) {
        lastError = error
        if (isMissing(error)) {
          // 正式文件不存在时继续看 .bak；.bak 也不存在就说明是首次运行。
          continue
        }
        if (error instanceof SyntaxError) {
          await archiveBroken(candidate, logger)
          continue
        }
        throw error
      }
    }
    throw lastError
  }

  async function load() {
    if (cache !== null) return cache
    try {
      const { raw, from } = await readFirstUsable()
      cache = normalizeState(raw, { autoUpdate })
      if (from !== statePath) {
        logger?.warn?.(`anthropic-skills: 正式状态文件不可用，已从 ${from} 恢复`)
        await writeJsonAtomic(statePath, cache).catch(() => {})
      }
    } catch (error) {
      if (!isMissing(error)) {
        logger?.warn?.(`anthropic-skills: 读取 state.json 失败：${error?.message ?? error}`)
      }
      // 首次运行或彻底读不到：以空状态起步，写盘时会重新建立文件。
      cache = emptyState(autoUpdate)
    }
    return cache
  }

  async function save() {
    const state = await load()
    await writeJsonAtomic(statePath, state)
    return state
  }

  return { path: statePath, load, save }
}
