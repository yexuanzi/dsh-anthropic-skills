/**
 * GitHub 加速地址的自动探测与下载回退。
 *
 * 背景：codeload.github.com 在某些网络里能握手、能跑 HEAD，但真下载时速率极低
 * 甚至卡死。这种情况下“连得上”不等于“下得下来”，所以探测必须真发一次带 Range
 * 的 GET 并检查实际字节数（见 http.js 的 probeUrl）。
 *
 * 策略：
 * 1. 把直连与所有加速站并发探测，按真实耗时排序；拿不到 4 KB 的一律淘汰。
 * 2. 下载按排序依次尝试，第一个成功的记为“当前加速地址”并写进状态；
 *    下次直接把它排到最前面，不再重复探测，也不再让慢速直连挡路。
 * 3. 当前地址失败就立刻作废重探，避免一直卡在已经坏掉的站点上。
 * 4. 探测结果有 TTL，过期自动重算；用户也可以在面板点「测速」强制重来。
 *
 * 隐私：加速站只会收到仓库的公开地址，GitHub 令牌只发给 api.github.com 直连，
 * 永远不会出现在加速地址的请求里。
 */
import { HubError, messageOf } from './errors.js'
import { systemHttp } from './http.js'

/** 直连不是“加速站”，但参与同一套排序，所以给它一个固定 id。 */
export const DIRECT_ID = 'direct'
export const DIRECT_LABEL = '直连 GitHub'

/**
 * 内置加速站。这些站点寿命不一，所以只作为候选：
 * 探测时会被真实过滤，失效的站点不会拖慢安装。
 */
export const DEFAULT_MIRRORS = Object.freeze([
  { id: 'gh-proxy.com', label: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
  { id: 'ghfast.top', label: 'ghfast.top', prefix: 'https://ghfast.top/' },
  { id: 'ghproxy.net', label: 'ghproxy.net', prefix: 'https://ghproxy.net/' },
  { id: 'gh-proxy.net', label: 'gh-proxy.net', prefix: 'https://gh-proxy.net/' },
  { id: 'gh.llkk.cc', label: 'gh.llkk.cc', prefix: 'https://gh.llkk.cc/' },
  { id: 'github.moeyy.xyz', label: 'github.moeyy.xyz', prefix: 'https://github.moeyy.xyz/' },
  { id: 'hub.gitmirror.com', label: 'hub.gitmirror.com', prefix: 'https://hub.gitmirror.com/' },
])

/** 规范化用户自定义的加速站配置：接受字符串或 { id, label, prefix }。 */
function normalizeMirrors(input) {
  if (!Array.isArray(input) || input.length === 0) return DEFAULT_MIRRORS
  const list = []
  for (const item of input) {
    if (typeof item === 'string' && /^https?:\/\//i.test(item)) {
      const prefix = item.endsWith('/') ? item : `${item}/`
      list.push({ id: prefix, label: new URL(prefix).host, prefix })
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const prefix = typeof item.prefix === 'string' ? item.prefix : ''
    if (!/^https?:\/\//i.test(prefix)) continue
    const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`
    list.push({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : normalized,
      label: typeof item.label === 'string' && item.label !== '' ? item.label : normalized,
      prefix: normalized,
    })
  }
  return list.length > 0 ? list : DEFAULT_MIRRORS
}

/** 一次探测要多久、探测结果保多久、每个下载候选最多等多久。 */
const PROBE_TIMEOUT_MS = 10_000
const PROBE_TTL_MS = 10 * 60 * 1000
/** 还有备选地址时，第一个候选最多用这么久，避免慢速直连把用户挡在门外。 */
const FIRST_ATTEMPT_BUDGET_MS = 90_000
const ATTEMPT_BUDGET_MS = 300_000

/**
 * @param {{
 *   config?: { mirror?: string, mirrors?: unknown[] },
 *   http?: typeof systemHttp,
 *   logger?: Console,
 *   now?: () => number,
 * }} [options]
 */
export function createMirrorResolver({ config = {}, http = systemHttp, logger = console, now = Date.now } = {}) {
  const raw = typeof config.mirror === 'string' ? config.mirror.trim() : ''
  // off = 只用直连；auto（默认）= 自动探测；其余视为用户指定的固定前缀。
  const mode = raw === 'off' || raw === 'direct'
    ? 'off'
    : (/^https?:\/\//i.test(raw) ? 'fixed' : 'auto')
  const fixedPrefix = mode === 'fixed' ? (raw.endsWith('/') ? raw : `${raw}/`) : ''
  const mirrors = normalizeMirrors(config.mirrors)

  /** @type {{ id: string, label: string, prefix: string }[]} 上次探测的排序结果 */
  let ranked = null
  let rankedAt = 0
  /** @type {Promise<{ id: string, label: string, prefix: string }[]> | null} 进行中的探测 */
  let probing = null
  /** 最近一次真正下载成功的地址；`chosen = null` 表示直连。 */
  let chosen = null
  let chosenAt = 0

  /** 从状态文件恢复上次的结论，重启后不必重新踩一遍慢速直连。 */
  function seed(saved) {
    if (saved === null || typeof saved !== 'object') return
    const id = typeof saved.id === 'string' ? saved.id : ''
    const at = Number.isFinite(saved.checkedAt) ? saved.checkedAt : 0
    if (id === '') return
    chosen = id === DIRECT_ID
      ? { id: DIRECT_ID, label: DIRECT_LABEL, prefix: '' }
      : mirrors.find((mirror) => mirror.id === id) ?? null
    chosenAt = at
  }

  function status() {
    const top = ranked?.[0]
    return {
      mode,
      // id/label 只表示“真的下载成功过”的地址，界面据此区分“已验证”和“仅预选”。
      id: chosen?.id ?? '',
      label: chosen?.label ?? '',
      checkedAt: chosenAt,
      probing: probing !== null,
      candidates: ranked === null ? 0 : ranked.length,
      preselectedId: top?.id ?? '',
      preselectedLabel: top?.label ?? '',
    }
  }

  /** 给一个原始 URL 加上某个候选的前缀。直连原样返回。 */
  function toCandidate(entry, url) {
    return {
      id: entry.id,
      label: entry.label,
      prefix: entry.prefix ?? '',
      url: entry.id === DIRECT_ID ? url : `${entry.prefix}${url}`,
    }
  }

  function allEntries() {
    return [
      { id: DIRECT_ID, label: DIRECT_LABEL, prefix: '' },
      ...mirrors,
    ]
  }

  /**
   * 并发探测所有候选，按真实耗时从快到慢排序。
   * 直连也参与，所以“哪边快用哪边”，而不是无条件偏向或排斥加速站。
   */
  async function probeOnce(probeUrl) {
    const entries = allEntries()
    const results = await Promise.all(entries.map(async (entry) => {
      const candidate = toCandidate(entry, probeUrl)
      const outcome = await http.probeUrl(candidate.url, { timeoutMs: PROBE_TIMEOUT_MS })
      return { entry, outcome }
    }))

    const usable = results
      .filter((item) => item.outcome.ok)
      .sort((left, right) => left.outcome.elapsed - right.outcome.elapsed)
      .map((item) => item.entry)

    if (usable.length === 0) {
      // 全都探不通也不能直接失败：也许是探测端点被拦而真实下载可用，
      // 交回完整候选列表让下载阶段逐个试，试不出来再报错。
      logger?.warn?.('anthropic-skills: 所有下载地址都没通过探测，将按默认顺序逐个尝试')
      return entries
    }

    const quickest = usable[0]
    logger?.info?.(`anthropic-skills: 下载地址探测完成，最快是 ${quickest.label}`)
    return usable
  }

  /** 探测（带 TTL 与并发去重），返回排好序的候选表。 */
  async function rank(probeUrl) {
    // 固定模式与关闭模式都不需要探测：候选是确定的。
    if (mode === 'off') return [{ id: DIRECT_ID, label: DIRECT_LABEL, prefix: '' }]
    if (mode === 'fixed') {
      let label = fixedPrefix
      try {
        label = new URL(fixedPrefix).host
      } catch {
        /* 非法前缀保持原样，下载阶段会给出明确失败 */
      }
      return [{ id: 'fixed', label, prefix: fixedPrefix }]
    }
    if (ranked !== null && now() - rankedAt < PROBE_TTL_MS) return ranked
    if (probing !== null) return probing
    probing = probeOnce(probeUrl)
      .then((value) => {
        ranked = value
        rankedAt = now()
        return value
      })
      .finally(() => { probing = null })
    return probing
  }

  /**
   * 为某个 URL 生成候选列表：当前成功过的地址排最前，其余按探测耗时。
   * 只在“记住的地址仍在本次候选里”时才提前，避免配置切换后继续用旧站点。
   * @param {string} url 原始 GitHub 地址
   */
  async function candidatesFor(url) {
    const rankedList = await rank(url)
    const preferred = chosen === null ? undefined : rankedList.find((entry) => entry.id === chosen.id)
    const ordered = preferred === undefined
      ? rankedList
      : [preferred, ...rankedList.filter((entry) => entry.id !== preferred.id)]
    return ordered.map((entry) => toCandidate(entry, url))
  }

  /** 记下这次成功的地址；只有变化时才由调用方持久化。 */
  function remember(candidate) {
    if (candidate === null) return false
    const same = chosen !== null && chosen.id === candidate.id
    chosen = { id: candidate.id, label: candidate.label, prefix: candidate.prefix ?? '' }
    chosenAt = now()
    return !same
  }

  function invalidate() {
    ranked = null
    rankedAt = 0
    if (chosen !== null) {
      chosen = null
      chosenAt = 0
    }
  }

  /**
   * 下载一个地址：按候选顺序逐个尝试，第一个成功的胜出。
   * @param {string} url 原始 GitHub 地址
   * @param {string} destination 目标文件
   * @returns {Promise<{ candidate: { id: string, label: string, prefix: string }, changed: boolean, failures: object[] }>}
   */
  async function download(url, destination) {
    const list = await candidatesFor(url)
    const failures = []
    for (const [index, candidate] of list.entries()) {
      // 有备选时，第一个候选不必耗满预算：慢速直连要尽快让位给加速站。
      const budget = index === 0 && list.length > 1 ? FIRST_ATTEMPT_BUDGET_MS : ATTEMPT_BUDGET_MS
      try {
        await http.downloadFile(candidate.url, destination, {
          timeoutMs: budget + 30_000,
          maxTimeMs: budget,
        })
        const changed = remember(candidate)
        if (candidate.id !== DIRECT_ID) {
          logger?.info?.(`anthropic-skills: 使用加速地址 ${candidate.label} 下载`)
        }
        return { candidate: { ...candidate, url: candidate.url }, changed, failures }
      } catch (error) {
        failures.push({ id: candidate.id, label: candidate.label, error: messageOf(error) })
        // 失败的就是刚记下的那个：作废缓存，下一轮重新探测。
        if (chosen !== null && chosen.id === candidate.id) {
          chosen = null
          chosenAt = 0
        }
        ranked = null
        rankedAt = 0
      }
    }

    const detail = failures.map((item) => `${item.label}（${item.error}）`).join('；')
    throw new HubError(
      `GitHub 与所有加速地址都下载失败，请检查网络；可在设置里配置 mirror 指定可用地址。失败详情：${detail}`,
      { status: 502 },
    )
  }

  /** 手动触发一次探测（面板「测速」按钮）。 */
  async function probe(url) {
    ranked = null
    rankedAt = 0
    const list = await rank(url)
    return {
      ...status(),
      // 测速的结论是“下一批候选里谁最快”，还没真正下过，所以用预选值回报。
      id: list[0]?.id ?? '',
      label: list[0]?.label ?? '',
      candidates: list.map((entry) => entry.label),
    }
  }

  return {
    mode,
    status,
    seed,
    probe,
    candidatesFor,
    download,
    remember,
    invalidate,
    /** 当前候选标签，供日志与诊断使用。 */
    labels: () => (ranked ?? []).map((entry) => entry.label),
  }
}
