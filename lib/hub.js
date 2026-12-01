/**
 * 技能仓库的业务核心。
 *
 * 职责边界：只管“技能目录里该有什么、账怎么记”，不碰 HTTP、不碰 DSH 服务、
 * 不碰界面。index.js 负责装配，routes.js 负责传输，tool.js 负责给 agent 用。
 *
 * 三条硬约束：
 * 1. 所有写操作串行（serialize）：两个按钮同时点，也不能让同一个目录被搬两次；
 * 2. 磁盘是唯一事实来源：是否安装看目录在不在，记账只用来解释这份目录从哪来；
 * 3. 覆盖先落暂存区（replaceDirectory）：复制失败时旧版本仍然完整可用。
 */
import { mkdir, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CATALOG, SOURCE, catalogEntry, isCatalogSkill } from './catalog.js'
import { HubError, HttpError, messageOf } from './errors.js'
import { systemHttp } from './http.js'
import { createInventory } from './inventory.js'
import { createMirrorResolver } from './mirror.js'
import { resolvePaths } from './paths.js'
import { createStateStore } from './state.js'
import {
  STAGING_DIR,
  assertSkillName,
  cleanStaging,
  isDirectory,
  isInside,
  moveDirectory,
  pathExists,
  readTextHead,
  removeQuietly,
  replaceDirectory,
  walkStats,
} from './fs.js'

/** 预览上限：SKILL.md 正常只有几 KB，超出的部分按字节截断，避免把大文件读进内存。 */
const PREVIEW_LIMIT = 400 * 1024

/** 只统计目录里的技能，忽略状态里可能残留的、已从来源删除的名字。 */
function installedNames(state) {
  return Object.keys(state.skills).filter(
    (name) => isCatalogSkill(name) && state.skills[name]?.installed === true,
  )
}

/** GitHub 请求头；有 token 就用上，匿名调用每小时只有 60 次。 */
function githubHeaders() {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-anthropic-skills',
  }
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  if (token !== '') headers.authorization = `Bearer ${token}`
  return headers
}

/** 从 commits atom feed 里取最新 commit sha：API 被墙时的替代通道，且可走加速站。 */
function parseAtomSha(body) {
  const match = /Grit::Commit\/([0-9a-f]{40})/i.exec(String(body ?? ''))
  return match === null ? '' : match[1].toLowerCase()
}

/**
 * @param {{
 *   config?: { autoUpdate?: boolean, checkIntervalHours?: number, ref?: string, home?: string,
 *              skillsRoot?: string, storeRoot?: string },
 *   logger?: Console,
 *   listAvailable?: () => Promise<unknown[]>,
 *   http?: typeof systemHttp,
 *   now?: () => number,
 * }} [options]
 */
export function createHub({ config = {}, logger = console, listAvailable, http = systemHttp, now = Date.now } = {}) {
  const paths = resolvePaths(config)
  const ref = typeof config.ref === 'string' && config.ref.trim() !== '' ? config.ref.trim() : SOURCE.ref
  const source = Object.freeze({ ...SOURCE, ref })

  const stateStore = createStateStore({ statePath: paths.statePath, logger, autoUpdate: config.autoUpdate !== false })
  const inventory = createInventory({ paths, logger, listAvailable })
  // 加速地址解析：探测、排序、下载回退都在这里，hub 只关心“最后用哪个”。
  const mirrors = createMirrorResolver({ config, http, logger, now })

  // 清掉上次异常退出留下的暂存目录；不阻塞启动，失败只记一条警告。
  void Promise.all([paths.skillsRoot, paths.storeRoot].map((root) => cleanStaging(join(root, STAGING_DIR))))
    .then((counts) => {
      const total = counts.reduce((sum, count) => sum + count, 0)
      if (total > 0) logger?.info?.(`anthropic-skills: 清理了 ${total} 个上次遗留的暂存目录`)
    })
    .catch(() => {})

  /** 写操作队列。activeLabel 只用于界面显示“正在做什么”，不参与调度。 */
  let queue = Promise.resolve()
  let active = 0
  let activeLabel = ''

  function serialize(label, task) {
    const run = queue.then(task, task)
    // 队列自身吞掉失败，避免上一个操作的异常让后续操作永远排不上。
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    active += 1
    activeLabel = label
    return run.finally(() => {
      active -= 1
      if (active === 0) activeLabel = ''
    })
  }

  /** 名字校验：先看格式，再看是否在目录里；错误统一转成可展示的 HubError。 */
  function checkedName(name) {
    let skill
    try {
      skill = assertSkillName(name)
    } catch (error) {
      throw new HubError(messageOf(error))
    }
    if (!isCatalogSkill(skill)) throw new HubError(`不在来源目录里的技能：${skill}`)
    return skill
  }

  function tarballUrl() {
    // codeload 接受分支、tag 与 commit sha，统一走 /tar.gz/<ref>。
    return `https://codeload.github.com/${source.owner}/${source.repo}/tar.gz/${encodeURI(source.ref)}`
  }

  /**
   * 解析解压结果：GitHub tarball 只有一个顶层目录。
   * 无论结构如何，返回的根必须仍在解压目录内，杜绝 ../ 把路径带出去。
   */
  async function archiveRoot(extracted) {
    const entries = await readdir(extracted)
    const candidate = entries.length === 1 ? join(extracted, entries[0]) : extracted
    if (!isInside(extracted, candidate)) throw new HubError('来源压缩包结构异常，拒绝在临时目录之外展开')
    return candidate
  }

  /** 下载一次来源仓库，把解压根交给 task，结束后无论成败都清掉临时目录。 */
  async function withSourceArchive(task) {
    const state = await stateStore.load()
    mirrors.seed(state.mirror)

    const workspace = join(tmpdir(), `dsh-anthropic-skills-${randomUUID()}`)
    await mkdir(workspace, { recursive: true })
    try {
      const archive = join(workspace, 'source.tar.gz')
      logger?.info?.(`anthropic-skills: 下载 ${source.label}@${source.ref}`)
      const outcome = await mirrors.download(tarballUrl(), archive)
      // 只有换了地址才写一次盘，避免每次安装都多一次 IO。
      if (outcome.changed) {
        state.mirror = {
          id: outcome.candidate.id,
          label: outcome.candidate.label,
          checkedAt: now(),
        }
        await stateStore.save()
      }
      const extracted = join(workspace, 'src')
      await mkdir(extracted, { recursive: true })
      await http.extractTarGz(archive, extracted)
      return await task(await archiveRoot(extracted))
    } finally {
      await removeQuietly(workspace)
    }
  }

  /**
   * 安装与更新共用的实现。
   * @param {string[]} names
   * @param {{ mode: 'install' | 'update' }} options
   */
  async function materialize(names, { mode }) {
    const state = await stateStore.load()
    const wanted = [...new Set((Array.isArray(names) ? names : [names]).map(String).filter((name) => name !== ''))]
    if (wanted.length === 0) throw new HubError('没有选中任何技能')
    for (const name of wanted) checkedName(name)

    if (mode === 'update') {
      const missing = wanted.filter((name) => state.skills[name]?.installed !== true)
      if (missing.length > 0) throw new HubError(`还没有安装，无法更新：${missing.join('、')}`)
    }

    // 先做只读检查，把能提前发现的问题全部列出来，再开始下载。
    const scanned = await inventory.scan({ force: true })
    const warnings = []
    for (const name of wanted) {
      const entry = catalogEntry(name)
      const clashes = inventory.conflictsFor(entry, state, scanned)
      if (clashes.length > 0) {
        warnings.push({ name, summary: clashes.map((item) => inventory.describe(entry, item)).join('；') })
      }
    }

    // 未托管的同名目录绝不覆盖：用户手工放进去的东西，只能由用户决定去留。
    for (const name of wanted) {
      const occupied = await isDirectory(join(paths.skillsRoot, name))
      if (occupied && state.skills[name]?.installed !== true) {
        throw new HubError(`${name} 已在技能目录里存在，且不是本插件安装的；先「接管」或手动处理再操作`)
      }
    }

    const result = await withSourceArchive(async (root) => {
      const subdir = join(root, source.subdir)
      if (!(await isDirectory(subdir))) {
        throw new HubError(`来源仓库里没有 ${source.subdir}/ 目录，可能仓库结构已变化`)
      }

      const installed = []
      const failed = []
      for (const name of wanted) {
        try {
          const from = join(subdir, name)
          if (!isInside(root, from) || !(await pathExists(join(from, 'SKILL.md')))) {
            failed.push({ name, error: `来源仓库里没有 ${source.subdir}/${name}/SKILL.md` })
            continue
          }
          const previous = state.skills[name] ?? {}
          // 保持原来的开关状态：停用中的技能不能因为一次更新或一次“重新安装”被偷偷启用。
          // 重装（install 分支）同样要守住这条，界面在“目录缺失”时给的就是重新安装按钮。
          const keepDisabled = previous.installed === true && previous.enabled === false
          const targetRoot = keepDisabled ? paths.storeRoot : paths.skillsRoot
          const target = join(targetRoot, name)
          // 同一个技能只保留一份：清掉另一侧的残留（例如用户手工复制出来的副本）。
          await removeQuietly(join(keepDisabled ? paths.skillsRoot : paths.storeRoot, name))
          await replaceDirectory(from, target, join(targetRoot, STAGING_DIR))

          const sizes = await walkStats(target)
          state.skills[name] = {
            installed: true,
            enabled: !keepDisabled,
            sha: state.remoteSha || previous.sha || '',
            ref: source.ref,
            source: source.label,
            installedAt: previous.installedAt || now(),
            updatedAt: now(),
            files: sizes.files,
            bytes: sizes.bytes,
          }
          installed.push(name)
        } catch (error) {
          // 单个技能失败不拖累同批的其他技能，但要在结果里明确报出来。
          logger?.warn?.(`anthropic-skills: ${mode === 'install' ? '安装' : '更新'} ${name} 失败：${messageOf(error)}`)
          failed.push({ name, error: messageOf(error) })
        }
      }
      if (installed.length > 0) await stateStore.save()
      return { installed, failed, warnings }
    })

    inventory.invalidate()
    return { ...result, snapshot: await snapshot() }
  }

  /** 每个目录条目一行，兼顾界面展示与工具摘要。scanned 与快照内其他冲突数据同源。 */
  async function buildRows(state, scanned) {
    const rows = []
    for (const entry of CATALOG) {
      const record = state.skills[entry.name]
      const inSkills = await isDirectory(join(paths.skillsRoot, entry.name))
      const inStore = await isDirectory(join(paths.storeRoot, entry.name))
      const managed = record?.installed === true
      // 是否安装以磁盘为准：目录被人手工挪走时，要显示“目录缺失”，而不是假装还在。
      const installed = inSkills || inStore
      const enabled = inSkills
      const missing = managed && !installed
      const updateAvailable = installed
        && typeof record?.sha === 'string' && record.sha !== ''
        && state.remoteSha !== ''
        && record.sha !== state.remoteSha
      const clashes = inventory.conflictsFor(entry, state, scanned)
      const conflict = clashes.length === 0
        ? null
        : {
          count: clashes.length,
          exact: clashes.some((item) => item.exact),
          summary: clashes.map((item) => inventory.describe(entry, item)).join('；'),
          sources: clashes.map((item) => ({
            name: item.name,
            provider: item.provider,
            source: item.source,
            path: item.path,
            exact: item.exact,
          })),
        }
      rows.push({
        name: entry.name,
        title: entry.title,
        category: entry.category,
        rating: entry.rating,
        desc: entry.desc,
        note: entry.note,
        installed,
        managed,
        enabled,
        missing,
        unmanaged: inSkills && !managed,
        updateAvailable,
        files: record?.files ?? 0,
        bytes: record?.bytes ?? 0,
        sha: record?.sha ?? '',
        updatedAt: record?.updatedAt ?? 0,
        conflict,
      })
    }
    return rows
  }

  /** 面板与工具读取的统一快照。refreshConflicts 会强制重扫已安装技能清单。 */
  async function snapshot({ refreshConflicts = false } = {}) {
    const state = await stateStore.load()
    const scanned = await inventory.scan({ force: refreshConflicts })
    const skills = await buildRows(state, scanned)
    // 加速地址状态来自内存里的解析器；它可能比状态文件更“新”（刚探测过）。
    const live = mirrors.status()
    const verifiedId = live.id || state.mirror.id
    const mirror = {
      mode: live.mode,
      id: verifiedId,
      // 只探测过还没下过时，用预选线路占位，界面会标注“预选”。
      label: live.label || state.mirror.label || live.preselectedLabel,
      verified: verifiedId !== '',
      checkedAt: live.checkedAt || state.mirror.checkedAt,
      probing: live.probing,
      candidates: live.candidates,
    }
    const conflicts = skills
      .filter((skill) => skill.conflict !== null)
      .map((skill) => ({ name: skill.name, installed: skill.installed, ...skill.conflict }))
    const count = (predicate) => skills.filter(predicate).length
    return {
      ok: true,
      source: { label: source.label, homepage: source.homepage, ref: source.ref },
      paths: { skillsRoot: paths.skillsRoot, storeRoot: paths.storeRoot, statePath: paths.statePath },
      autoUpdate: state.autoUpdate,
      remoteSha: state.remoteSha,
      checkedAt: state.checkedAt,
      mirror,
      // 与上面的冲突列表同源：同一个 scanned 既算徽章又算这里的时间戳。
      conflictsCheckedAt: inventory.scannedAt(scanned),
      running: activeLabel === '' ? null : activeLabel,
      conflicts,
      counts: {
        total: skills.length,
        installed: count((s) => s.installed && s.managed),
        enabled: count((s) => s.enabled && s.managed),
        updatable: count((s) => s.updateAvailable),
        missing: count((s) => s.missing),
        unmanaged: count((s) => s.unmanaged),
        conflicts: conflicts.length,
      },
      // 「一键安装推荐」按钮用：总共有几个推荐、其中还有几个可以装。
      recommended: {
        total: count((s) => s.rating === 'recommend'),
        pending: count((s) => s.rating === 'recommend'
          && !(s.installed && s.managed)
          && !s.unmanaged),
      },
      skills,
    }
  }

  async function install(names) {
    return serialize('install', () => materialize(names, { mode: 'install' }))
  }

  /**
   * 一键安装目录里所有「推荐」评级的技能。
   *
   * 与逐条点安装的区别在于“批量的容错”：
   * - 已装好的、以及目录里被未托管同名技能占位的，计入 skipped 而不是让整批失败；
   * - 需要重装（目录缺失）的也纳入，重装仍保留原停用状态（由 materialize 保证）；
   * - 只有真正没装的才下载，避免为了一个已存在的技能重下整仓库。
   */
  async function installRecommended() {
    return serialize('install-recommended', async () => {
      const state = await stateStore.load()
      const targets = []
      const skipped = []
      for (const entry of CATALOG) {
        if (entry.rating !== 'recommend') continue
        const managed = state.skills[entry.name]?.installed === true
        const inSkills = await isDirectory(join(paths.skillsRoot, entry.name))
        const inStore = await isDirectory(join(paths.storeRoot, entry.name))
        if (managed && (inSkills || inStore)) {
          skipped.push({ name: entry.name, reason: '已安装' })
          continue
        }
        if (!managed && inSkills) {
          skipped.push({ name: entry.name, reason: '技能目录里已有未托管的同名技能，需先「接管」' })
          continue
        }
        targets.push(entry.name)
      }

      if (targets.length === 0) {
        return { installed: [], failed: [], warnings: [], skipped, snapshot: await snapshot() }
      }
      const result = await materialize(targets, { mode: 'install' })
      return { ...result, skipped }
    })
  }

  /** 手动测速：清掉缓存重新探测所有下载地址，返回排序结果。 */
  async function probeMirrors() {
    const outcome = await mirrors.probe(tarballUrl())
    return { ...outcome, snapshot: await snapshot() }
  }

  async function update(names) {
    return serialize('update', async () => {
      const state = await stateStore.load()
      const all = names === undefined || names === null || (Array.isArray(names) && names.length === 0)
      const targets = all ? installedNames(state) : [].concat(names).map(String)
      if (targets.length === 0) throw new HubError('还没有安装任何技能')
      return materialize(targets, { mode: 'update' })
    })
  }

  async function toggle(name, enabled) {
    const skill = checkedName(name)
    return serialize(enabled ? 'enable' : 'disable', async () => {
      const state = await stateStore.load()
      const record = state.skills[skill]
      const from = join(enabled ? paths.storeRoot : paths.skillsRoot, skill)
      const to = join(enabled ? paths.skillsRoot : paths.storeRoot, skill)
      // 目标已存在说明磁盘与记账不一致，宁可报错让用户刷新，也不替用户做决定。
      if (await pathExists(to)) {
        throw new HubError(`${skill} 已在${enabled ? '启用' : '停用'}位置，可能是手工改过目录；刷新后再试`)
      }
      if (!(await pathExists(from))) {
        throw new HubError(record?.installed === true
          ? `${skill} 的技能目录缺失，请先重新安装`
          : `${skill} 还没有安装`)
      }
      // 目录存在但账上没有：那是用户手工放进来的技能，不能借开关把它接管掉。
      if (record?.installed !== true) {
        throw new HubError(`${skill} 未托管（或记账已丢失），先「接管」再操作`)
      }
      await moveDirectory(from, to)
      state.skills[skill] = {
        ...(record ?? {}),
        installed: true,
        enabled: Boolean(enabled),
        sha: record?.sha ?? '',
        ref: source.ref,
        source: record?.source || source.label,
        installedAt: record?.installedAt || now(),
        updatedAt: record?.updatedAt || now(),
      }
      await stateStore.save()
      inventory.invalidate()
      return snapshot()
    })
  }

  async function remove(name) {
    const skill = checkedName(name)
    return serialize('remove', async () => {
      const state = await stateStore.load()
      // 只删自己装的：未托管目录必须走 adopt，避免误点一下就把用户的东西删了。
      if (state.skills[skill]?.installed !== true) {
        throw new HubError(`${skill} 不是本插件安装的，先「接管」再卸载`)
      }
      await removeQuietly(join(paths.skillsRoot, skill))
      await removeQuietly(join(paths.storeRoot, skill))
      delete state.skills[skill]
      await stateStore.save()
      inventory.invalidate()
      return snapshot()
    })
  }

  /** 接管技能目录里已经存在、但不由本插件安装的同名目录。 */
  async function adopt(name) {
    const skill = checkedName(name)
    return serialize('adopt', async () => {
      const state = await stateStore.load()
      const target = join(paths.skillsRoot, skill)
      if (!(await isDirectory(target))) throw new HubError(`${skill} 不在技能目录里，无法接管`)
      if (state.skills[skill]?.installed === true) throw new HubError(`${skill} 已由本插件管理，无需接管`)
      const sizes = await walkStats(target)
      state.skills[skill] = {
        installed: true,
        enabled: true,
        // 接管的内容按“当前远程版本”记账，这样接下来的更新检查可以据此判断是否变过。
        sha: state.remoteSha || '',
        ref: source.ref,
        source: 'adopted',
        installedAt: now(),
        updatedAt: now(),
        files: sizes.files,
        bytes: sizes.bytes,
      }
      await stateStore.save()
      inventory.invalidate()
      return snapshot()
    })
  }

  /**
   * 查询来源仓库该 ref 的最新 commit sha。
   *
   * 三级回退，因为 api.github.com 在受限网络里常常连不上，而加速站只代理
   * github.com 的网页：先试官方 API，再试 commits 的 atom feed（纯文本、体积小），
   * 最后让 atom feed 走加速地址。只有三级都失败才报错。
   * 令牌只发给 api.github.com 直连，绝不带到加速站。
   */
  async function resolveRemoteSha() {
    const failures = []
    let apiError

    try {
      const payload = await http.fetchJson(
        `https://api.github.com/repos/${source.owner}/${source.repo}/commits/${encodeURIComponent(source.ref)}`,
        { headers: githubHeaders() },
      )
      const sha = typeof payload?.sha === 'string' ? payload.sha.trim().toLowerCase() : ''
      if (/^[0-9a-f]{7,40}$/.test(sha)) return { sha, via: 'api' }
      failures.push('GitHub API 返回的 sha 不合法')
    } catch (error) {
      apiError = error
      failures.push(messageOf(error))
    }

    const atomUrl = `https://github.com/${source.owner}/${source.repo}/commits/${encodeURIComponent(source.ref)}.atom`
    const candidates = await mirrors.candidatesFor(atomUrl)
    for (const candidate of candidates) {
      try {
        const { status, body } = await http.fetchText(candidate.url, { timeoutMs: 20_000 })
        // 加速站返回错误页时常常是 200 + HTML，所以不仅看状态码，还要能解析出 commit。
        if (status >= 400) {
          failures.push(`${candidate.label} HTTP ${status}`)
          continue
        }
        const sha = parseAtomSha(body)
        if (sha === '') {
          failures.push(`${candidate.label} 的 atom 里没有 commit`)
          continue
        }
        mirrors.remember(candidate)
        return { sha, via: candidate.label }
      } catch (error) {
        failures.push(`${candidate.label}：${messageOf(error)}`)
      }
    }

    // 限流是“等一会儿/配令牌就能解决”的问题，别被降级成 500 让人以为插件坏了。
    if (apiError instanceof HttpError && (apiError.status === 403 || apiError.status === 429)) {
      throw new HubError(
        `${apiError.message}；atom feed 也没能绕过，稍后再试`,
        { status: 429 },
      )
    }
    throw new HubError(
      `拿不到最新的 commit 信息（官方 API 与 atom feed 都不通）。安装与更新仍然可用，只是暂时无法判断“有没有新版本”。详情：${failures.slice(0, 4).join('；')}`,
      { status: 502 },
    )
  }

  /** 查询来源仓库该 ref 的最新 commit，记录 sha 与检查时间。 */
  async function check() {
    return serialize('check', async () => {
      const state = await stateStore.load()
      const before = state.remoteSha
      const { sha, via } = await resolveRemoteSha()
      state.remoteSha = sha
      state.checkedAt = now()
      await stateStore.save()
      return {
        sha,
        via,
        changed: before !== '' && before !== sha,
        firstCheck: before === '',
        snapshot: await snapshot(),
      }
    })
  }

  async function setAutoUpdate(enabled) {
    // 缺参数不能当成“关闭”：那会在 agent 少传一个字段时静默改掉用户设置。
    if (typeof enabled !== 'boolean') {
      throw new HubError('autoUpdate 需要明确的布尔值 enabled（true 或 false）')
    }
    return serialize('autoUpdate', async () => {
      const state = await stateStore.load()
      state.autoUpdate = enabled
      await stateStore.save()
      return snapshot()
    })
  }

  /** 定时任务的入口；同一时刻只允许一个 tick，避免与手动操作叠在一起。 */
  let ticking = false
  async function autoUpdateTick() {
    if (ticking) return { skipped: 'busy' }
    ticking = true
    try {
      const before = await stateStore.load()
      if (!before.autoUpdate) return { skipped: 'disabled' }
      const candidates = installedNames(before)
      // 拿不到远程版本号（离线）不算错误：记一笔就等下一轮，不要让它变成循环告警。
      let checked
      try {
        checked = await check()
      } catch (error) {
        logger?.warn?.(`anthropic-skills: 本轮跳过自动更新，${messageOf(error)}`)
        return { skipped: 'offline', error: messageOf(error) }
      }
      if (!checked.changed) return { ...checked, updated: [], failed: [] }
      // check 期间可能有人手动卸载或手工删账：以最新状态取交集，
      // 否则一个失效的名字会让整批自动更新以“还没有安装”告终。
      const latest = await stateStore.load()
      const present = new Set(installedNames(latest))
      const targets = candidates.filter((name) => present.has(name))
      if (targets.length === 0) return { ...checked, updated: [], failed: [] }
      logger?.info?.(`anthropic-skills: 远程已更新到 ${checked.sha.slice(0, 7)}，开始更新 ${targets.length} 个技能`)
      const outcome = await update(targets)
      return { ...checked, updated: outcome.installed, failed: outcome.failed }
    } finally {
      ticking = false
    }
  }

  async function preview(name) {
    const skill = checkedName(name)
    for (const [where, root] of [['skills', paths.skillsRoot], ['store', paths.storeRoot]]) {
      const file = join(root, skill, 'SKILL.md')
      if (!(await pathExists(file))) continue
      const { text, bytes, truncated } = await readTextHead(file, PREVIEW_LIMIT)
      return { name: skill, where, path: file, bytes, truncated, text }
    }
    throw new HubError(`${skill} 还没有安装，没有可预览的内容`, { status: 404 })
  }

  /** 强制重扫并返回冲突报告（面板的“检测冲突”按钮与工具都走这里）。 */
  async function conflicts() {
    inventory.invalidate()
    const snap = await snapshot({ refreshConflicts: true })
    return {
      checkedAt: snap.conflictsCheckedAt,
      count: snap.conflicts.length,
      conflicts: snap.conflicts,
      counts: snap.counts,
    }
  }

  return {
    paths,
    source,
    snapshot,
    install,
    installRecommended,
    probeMirrors,
    update,
    toggle,
    remove,
    adopt,
    check,
    preview,
    setAutoUpdate,
    autoUpdateTick,
    conflicts,
    /** 当前正在执行的写操作标签，供界面与日志使用。 */
    running: () => (activeLabel === '' ? null : activeLabel),
  }
}
