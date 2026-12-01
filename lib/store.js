/**
 * Skill store: the files DSH actually loads, the attic for disabled skills,
 * the persisted bookkeeping, and the GitHub operations behind them.
 *
 * DSH discovers user skills in `<DSH_HOME>/skills/<name>/SKILL.md` and reloads
 * that directory live, so "disable" is implemented by moving a directory into
 * the hub's own store instead of touching DSH configuration.
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CATALOG, SOURCE, catalogEntry } from './catalog.js'
import { downloadFile, extractTarGz, fetchJson } from './http.js'

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i
const STATE_VERSION = 1
const PREVIEW_LIMIT = 400 * 1024

/** Paths the hub owns; `<DSH_HOME>` matches the runtime's own data directory. */
export function defaultPaths(config = {}) {
  const home = config.home || process.env.DSH_HOME || join(homedir(), '.dsh')
  const hubRoot = join(home, 'anthropic-skills')
  return {
    home,
    hubRoot,
    skillsRoot: config.skillsRoot || join(home, 'skills'),
    storeRoot: config.storeRoot || join(hubRoot, 'store'),
    statePath: join(hubRoot, 'state.json'),
  }
}

const exists = (path) => existsSync(path)

async function isDirectory(path) {
  try { return (await stat(path)).isDirectory() } catch { return false }
}

async function walkStats(root) {
  let files = 0
  let bytes = 0
  async function visit(directory) {
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) {
        files += 1
        try { bytes += (await stat(path)).size } catch {}
      }
    }
  }
  await visit(root)
  return { files, bytes }
}

/** Move a directory, falling back to copy+delete across volumes. */
async function moveDirectory(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
    return
  } catch (error) {
    if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error
  }
  await cp(from, to, { recursive: true, force: true, errorOnExist: false })
  await rm(from, { recursive: true, force: true })
}

function assertManagedName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`非法技能名：${String(name)}`)
  if (catalogEntry(name) === undefined) throw new Error(`不在来源目录里的技能：${name}`)
}

function freshState(autoUpdate) {
  return {
    version: STATE_VERSION,
    autoUpdate: autoUpdate !== false,
    remoteSha: '',
    checkedAt: 0,
    skills: {},
  }
}

/** Conflict scans reuse one inventory for this long; the panel polls every 20s. */
const CONFLICT_TTL_MS = 15_000

/** Names are compared case- and separator-insensitively: `canvas_design` ~ `canvas-design`. */
function normalizeSkillName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/_/g, '-')
}

function isInside(root, candidate) {
  if (typeof candidate !== 'string' || candidate === '') return false
  const left = root.replace(/[\\/]+$/, '').toLowerCase()
  const right = candidate.replace(/[\\/]+$/, '').toLowerCase()
  return right === left || right.startsWith(`${left}\\`) || right.startsWith(`${left}/`)
}

export function createHub({ config = {}, logger = console, listAvailable } = {}) {
  const paths = defaultPaths(config)
  const source = { ...SOURCE, ref: config.ref || SOURCE.ref }
  let state
  let queue = Promise.resolve()
  let running = null
  let inventoryCache

  /** Serialize every mutation so two clicks cannot interleave on one directory. */
  function exclusive(task, label = 'operation') {
    const run = queue.then(task, task)
    running = label
    queue = run.then(() => undefined, () => undefined).finally(() => { running = null })
    return run
  }

  async function loadState() {
    if (state !== undefined) return state
    try {
      const raw = await readFile(paths.statePath, 'utf8')
      const parsed = JSON.parse(raw)
      state = {
        ...freshState(parsed.autoUpdate),
        ...parsed,
        skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {},
      }
      if (typeof state.autoUpdate !== 'boolean') state.autoUpdate = config.autoUpdate !== false
    } catch {
      state = freshState(config.autoUpdate)
    }
    return state
  }

  async function saveState() {
    const current = await loadState()
    await mkdir(dirname(paths.statePath), { recursive: true })
    await writeFile(paths.statePath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  }

  /**
   * Every skill the running Harness can currently offer, keyed by normalized
   * name: plugin-registered ones (office, market-pro, ...), other filesystem
   * roots (agents root, project roots), plus raw directories under our own
   * skills root so an unmanaged copy is caught even when the registry hides it
   * behind a same-name winner.
   */
  async function localSkillInventory({ force = false } = {}) {
    if (!force && inventoryCache !== undefined && Date.now() - inventoryCache.at < CONFLICT_TTL_MS) {
      return inventoryCache.value
    }
    const byName = new Map()
    const seen = new Set()
    const add = (entry) => {
      const key = normalizeSkillName(entry.name)
      if (key === '') return
      const identity = `${key}\u0000${entry.path ?? ''}\u0000${entry.provider ?? ''}\u0000${entry.origin ?? ''}`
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
          add({
            name: item.name,
            provider: typeof item.provider === 'string' ? item.provider : 'unknown',
            source: typeof item.source === 'string' ? item.source : '',
            path: typeof item.path === 'string' ? item.path : '',
            origin: 'registry',
          })
        }
      } catch (error) {
        logger.warn?.(`anthropic-skills: 读取技能注册表失败：${error?.message ?? error}`)
      }
    }

    for (const root of [paths.skillsRoot, paths.storeRoot]) {
      let entries = []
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

    const value = byName
    inventoryCache = { at: Date.now(), value }
    return value
  }

  /** Human-readable reason for one conflicting skill. */
  function describeConflict(entry, item) {
    const label = item.exact ? entry.name : `${entry.name}（来源写法 ${item.name}）`
    if (item.origin === 'directory') return `${label}：技能目录里已有一个未托管的同名目录`
    if (item.provider === 'filesystem') {
      return item.path === '' ? `${label}：文件系统里另有同名技能` : `${label}：文件系统另一处已有同名技能（${item.path}）`
    }
    const provider = item.provider === '' || item.provider === 'unknown' ? '其他插件' : item.provider
    return `${label}：${provider} 已提供同名技能`
  }

  /**
   * Conflicts for one catalog entry: any same-named skill the Harness offers
   * from somewhere other than this plugin's own installed copies.
   */
  function conflictsForEntry(entry, inventory, current) {
    const record = current.skills[entry.name]
    const found = inventory.get(normalizeSkillName(entry.name)) ?? []
    const conflicts = []
    for (const item of found) {
      // Our own copies are not conflicts.
      if (isInside(paths.skillsRoot, item.path) || isInside(paths.storeRoot, item.path)) {
        // Unless the directory on disk is not one this plugin installed.
        if (item.origin === 'directory' && record?.installed !== true) {
          conflicts.push({ ...item, exact: item.name === entry.name })
        }
        continue
      }
      conflicts.push({ ...item, exact: item.name === entry.name })
    }
    return conflicts
  }

  /** Per-skill view for the UI and the tool. */
  async function rows(inventory) {
    const current = await loadState()
    const available = inventory ?? (await localSkillInventory())
    const list = []
    for (const entry of CATALOG) {
      const record = current.skills[entry.name]
      const inSkills = await isDirectory(join(paths.skillsRoot, entry.name))
      const inStore = await isDirectory(join(paths.storeRoot, entry.name))
      const managed = Boolean(record?.installed)
      // Presence comes from the filesystem, never from the record alone: a
      // skill moved or deleted by hand must show up as missing, not as enabled.
      const installed = inSkills || inStore
      const missing = managed && !installed
      const enabled = inSkills
      const updateAvailable = installed && Boolean(record?.sha) && Boolean(current.remoteSha) && record.sha !== current.remoteSha
      const conflicts = conflictsForEntry(entry, available, current)
      list.push({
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
        conflict: conflicts.length === 0
          ? null
          : {
            count: conflicts.length,
            exact: conflicts.some((item) => item.exact),
            summary: conflicts.map((item) => describeConflict(entry, item)).join('；'),
            sources: conflicts.map((item) => ({
              name: item.name,
              provider: item.provider,
              source: item.source,
              path: item.path,
              exact: item.exact,
            })),
          },
      })
    }
    return list
  }

  async function snapshot({ refreshConflicts = false } = {}) {
    const current = await loadState()
    const inventory = await localSkillInventory({ force: refreshConflicts })
    const skills = await rows(inventory)
    const conflicts = skills
      .filter((skill) => skill.conflict !== null)
      .map((skill) => ({ name: skill.name, installed: skill.installed, ...skill.conflict }))
    return {
      ok: true,
      source: { label: source.label, homepage: source.homepage, ref: source.ref },
      paths: { skillsRoot: paths.skillsRoot, storeRoot: paths.storeRoot, statePath: paths.statePath },
      autoUpdate: current.autoUpdate,
      remoteSha: current.remoteSha,
      checkedAt: current.checkedAt,
      conflictsCheckedAt: inventoryCache?.at ?? 0,
      running,
      conflicts,
      counts: {
        total: skills.length,
        installed: skills.filter((s) => s.installed && s.managed).length,
        enabled: skills.filter((s) => s.enabled && s.managed).length,
        updatable: skills.filter((s) => s.updateAvailable).length,
        missing: skills.filter((s) => s.missing).length,
        unmanaged: skills.filter((s) => s.unmanaged).length,
        conflicts: conflicts.length,
      },
      skills,
    }
  }

  function tarballUrl() {
    return `https://codeload.github.com/${source.owner}/${source.repo}/tar.gz/refs/heads/${source.ref}`
  }

  /** Download and extract the source once, hand its root to `task`, clean up after. */
  async function withSourceArchive(task) {
    const workspace = join(tmpdir(), `dsh-anthropic-skills-${randomUUID()}`)
    await mkdir(workspace, { recursive: true })
    try {
      const archive = join(workspace, 'source.tar.gz')
      logger.info?.(`anthropic-skills: 下载 ${source.label}@${source.ref}`)
      await downloadFile(tarballUrl(), archive)
      const extracted = join(workspace, 'src')
      await mkdir(extracted, { recursive: true })
      await extractTarGz(archive, extracted)
      const entries = await readdir(extracted)
      const root = entries.length === 1 ? join(extracted, entries[0]) : extracted
      return await task(root)
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Copy the requested skills out of an extracted archive and record them. */
  async function materialize(names, { mode }) {
    const current = await loadState()
    const wanted = names.map((name) => { assertManagedName(name); return name })
    if (wanted.length === 0) throw new Error('没有选中任何技能')

    // Report name clashes before touching disk: installing over a same-named
    // local skill would make one of the two unreachable with no visible reason.
    const inventory = await localSkillInventory({ force: true })
    const warnings = []
    for (const name of wanted) {
      const entry = catalogEntry(name)
      const clashes = conflictsForEntry(entry, inventory, current)
        .filter((item) => !(item.origin === 'directory' && current.skills[name]?.installed))
      if (clashes.length > 0) {
        warnings.push({ name, summary: clashes.map((item) => describeConflict(entry, item)).join('；') })
      }
    }

    for (const name of wanted) {
      if (exists(join(paths.skillsRoot, name)) && !current.skills[name]?.installed) {
        throw new Error(`${name} 已存在于 ${paths.skillsRoot} 且不是本插件安装的，先手动处理再装`)
      }
    }
    const result = await withSourceArchive(async (root) => {
      const installed = []
      const failed = []
      for (const name of wanted) {
        const from = join(root, source.subdir, name)
        if (!exists(join(from, 'SKILL.md'))) {
          failed.push({ name, error: '来源里没有这个技能目录' })
          continue
        }
        const keepDisabled = mode === 'update' && current.skills[name]?.enabled === false
        const to = keepDisabled ? join(paths.storeRoot, name) : join(paths.skillsRoot, name)
        await rm(join(paths.skillsRoot, name), { recursive: true, force: true })
        await rm(join(paths.storeRoot, name), { recursive: true, force: true })
        await mkdir(dirname(to), { recursive: true })
        await cp(from, to, { recursive: true, force: true })
        const sizes = await walkStats(to)
        const now = Date.now()
        current.skills[name] = {
          installed: true,
          enabled: !keepDisabled,
          sha: current.remoteSha || '',
          ref: source.ref,
          source: source.label,
          installedAt: current.skills[name]?.installedAt ?? now,
          updatedAt: now,
          files: sizes.files,
          bytes: sizes.bytes,
        }
        installed.push(name)
      }
      await saveState()
      return { installed, failed, warnings }
    })
    inventoryCache = undefined
    return { ...result, snapshot: await snapshot() }
  }

  async function install(names) {
    return exclusive(() => materialize([].concat(names), { mode: 'install' }), 'install')
  }

  async function update(names) {
    const current = await loadState()
    const targets = names === undefined || names === null || (Array.isArray(names) && names.length === 0)
      ? Object.keys(current.skills).filter((name) => current.skills[name]?.installed)
      : [].concat(names)
    if (targets.length === 0) throw new Error('还没有安装任何技能')
    return exclusive(() => materialize(targets, { mode: 'update' }), 'update')
  }

  async function toggle(name, enabled) {
    assertManagedName(name)
    return exclusive(async () => {
      const current = await loadState()
      const from = enabled ? join(paths.storeRoot, name) : join(paths.skillsRoot, name)
      const to = enabled ? join(paths.skillsRoot, name) : join(paths.storeRoot, name)
      if (exists(to)) throw new Error(`${name} 已经在目标位置`)
      if (!exists(from)) {
        throw new Error(current.skills[name]?.installed
          ? `${name} 的目录缺失，先重新安装`
          : `${name} 还没有安装`)
      }
      await moveDirectory(from, to)
      current.skills[name] = {
        ...(current.skills[name] ?? {}),
        installed: true,
        enabled: Boolean(enabled),
        sha: current.skills[name]?.sha ?? '',
        updatedAt: current.skills[name]?.updatedAt ?? Date.now(),
      }
      await saveState()
      return snapshot()
    }, enabled ? 'enable' : 'disable')
  }

  async function remove(name) {
    assertManagedName(name)
    return exclusive(async () => {
      const current = await loadState()
      // Never delete a directory this plugin did not install: an unmanaged
      // skill has to be adopted first, so a stray click cannot destroy it.
      if (!current.skills[name]?.installed) throw new Error(`${name} 不是本插件安装的，先接管再卸载`)
      await rm(join(paths.skillsRoot, name), { recursive: true, force: true })
      await rm(join(paths.storeRoot, name), { recursive: true, force: true })
      delete current.skills[name]
      await saveState()
      return snapshot()
    }, 'remove')
  }

  /** Adopt a skill directory that already sits in the skills root. */
  async function adopt(name) {
    assertManagedName(name)
    return exclusive(async () => {
      const current = await loadState()
      if (!(await isDirectory(join(paths.skillsRoot, name)))) throw new Error(`${name} 不在技能目录里，无法接管`)
      const sizes = await walkStats(join(paths.skillsRoot, name))
      current.skills[name] = {
        installed: true,
        enabled: true,
        sha: current.remoteSha || '',
        ref: source.ref,
        source: 'adopted',
        installedAt: Date.now(),
        updatedAt: Date.now(),
        files: sizes.files,
        bytes: sizes.bytes,
      }
      await saveState()
      return snapshot()
    }, 'adopt')
  }

  async function check() {
    const current = await loadState()
    const before = current.remoteSha
    const payload = await fetchJson(`https://api.github.com/repos/${source.owner}/${source.repo}/commits/${source.ref}`)
    const sha = typeof payload?.sha === 'string' ? payload.sha : ''
    if (!sha) throw new Error('GitHub 没有返回 commit sha')
    current.remoteSha = sha
    current.checkedAt = Date.now()
    await saveState()
    return { sha, changed: before !== '' && before !== sha, firstCheck: before === '', snapshot: await snapshot() }
  }

  async function setAutoUpdate(enabled) {
    const current = await loadState()
    current.autoUpdate = Boolean(enabled)
    await saveState()
    return snapshot()
  }

  /** Automatic pass: compare the remote revision and update installed skills. */
  async function autoUpdateTick() {
    const current = await loadState()
    if (!current.autoUpdate) return { skipped: 'disabled' }
    const installed = Object.keys(current.skills).filter((name) => current.skills[name]?.installed)
    const checked = await check()
    if (installed.length === 0) return { ...checked, updated: [] }
    if (!checked.changed) return { ...checked, updated: [] }
    logger.info?.(`anthropic-skills: 远程已更新到 ${checked.sha.slice(0, 7)}，开始更新 ${installed.length} 个技能`)
    const outcome = await update(installed)
    return { ...checked, updated: outcome.installed, failed: outcome.failed }
  }

  async function preview(name) {
    assertManagedName(name)
    for (const [where, root] of [['skills', paths.skillsRoot], ['store', paths.storeRoot]]) {
      const file = join(root, name, 'SKILL.md')
      if (!exists(file)) continue
      const text = await readFile(file, 'utf8')
      return {
        name,
        where,
        path: file,
        bytes: Buffer.byteLength(text),
        truncated: text.length > PREVIEW_LIMIT,
        text: text.length > PREVIEW_LIMIT ? text.slice(0, PREVIEW_LIMIT) : text,
      }
    }
    throw new Error(`${name} 还没有安装，没有可预览的内容`)
  }

  /** Re-scan local skills and report every name clash with the catalog. */
  async function conflicts() {
    inventoryCache = undefined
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
    rows,
    install,
    update,
    toggle,
    remove,
    adopt,
    check,
    preview,
    setAutoUpdate,
    autoUpdateTick,
    conflicts,
    localSkillInventory,
    exclusive,
    running: () => running,
  }
}
