/**
 * 技能仓库行为测试。
 *
 * 不联网、不碰真实 DSH_HOME：每个用例建一个临时 home，用一个本地 tar.gz
 * 冒充 GitHub 来源，用注入的 http 层替换下载与 API 调用。这样测试跑的是
 * 真实的目录搬移、状态落盘与冲突判断逻辑，而不是 mock 出来的假象。
 */
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HttpError, statusOf } from '../lib/errors.js'
import { extractTarGz, runProgram } from '../lib/http.js'
import { createHub } from '../lib/hub.js'
import { isDirectory } from '../lib/fs.js'

const QUIET = { info() {}, warn() {}, error() {} }

/** 版本 A / B 各打一个 tarball，模拟来源仓库的两次 commit。 */
async function buildArchives(t) {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-skills-fixture-'))
  t.after(() => rm(parent, { recursive: true, force: true }))

  async function build(version) {
    const root = join(parent, `repo-${version}`)
    for (const name of ['pdf', 'canvas-design', 'frontend-design']) {
      const directory = join(root, 'skills', name)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), `# ${name}\n\nversion ${version}\n`, 'utf8')
      await writeFile(join(directory, 'extra.txt'), `${name} ${version}`, 'utf8')
    }
    const archive = join(parent, `source-${version}.tar.gz`)
    await runProgram('tar', ['-czf', archive, '-C', parent, `repo-${version}`])
    return archive
  }

  return { a: await build('A'), b: await build('B') }
}

/**
 * 注入的 http 层：把下载变成复制本地 tar，把 API 变成返回当前 sha。
 *
 * 探测一律“直连最快”，这样下载仍然走原始地址，测试不依赖加速站的排序；
 * 需要验证加速回退的用例会自己传 http。
 */
function fakeHttp(archives, shaRef) {
  return {
    async downloadFile(_url, destination) {
      await cp(archives[shaRef.archive], destination)
    },
    extractTarGz,
    async probeUrl(url) {
      // 直连（原始 codeload 地址）给最快耗时，确保排序后仍在第一位。
      const direct = url.startsWith('https://codeload.github.com/')
      return { ok: true, status: 206, elapsed: direct ? 10 : 5_000, bytes: 16_384 }
    },
    async fetchJson() {
      return { sha: shaRef.sha }
    },
    async fetchText() {
      return { status: 200, body: '' }
    },
  }
}

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-skills-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function makeHub(home, { archives, shaRef, listAvailable } = {}) {
  return createHub({
    config: { home },
    logger: QUIET,
    listAvailable: listAvailable ?? (async () => []),
    http: fakeHttp(archives ?? {}, shaRef ?? { sha: '', archive: 'a' }),
  })
}

async function readState(home) {
  return JSON.parse(await readFile(join(home, 'anthropic-skills', 'state.json'), 'utf8'))
}

test('安装：只拷贝选中的技能，并记账', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })

  const result = await hub.install(['pdf'])
  assert.deepEqual(result.installed, ['pdf'])
  assert.deepEqual(result.failed, [])
  assert.equal(await isDirectory(join(home, 'skills', 'pdf')), true)
  assert.equal(await isDirectory(join(home, 'skills', 'canvas-design')), false)
  assert.equal(await readFile(join(home, 'skills', 'pdf', 'extra.txt'), 'utf8'), 'pdf A')

  const snap = await hub.snapshot()
  const row = snap.skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.installed, true)
  assert.equal(row.enabled, true)
  assert.equal(row.managed, true)
  assert.equal(row.unmanaged, false)
  assert.equal(row.files, 2)
  assert.ok(row.bytes > 0)
  assert.equal(snap.counts.installed, 1)
  assert.equal(snap.counts.enabled, 1)

  const state = await readState(home)
  assert.equal(state.skills.pdf.installed, true)
  assert.equal(state.skills.pdf.enabled, true)
})

test('校验：未知名字、路径穿越与非目录名一律拒绝', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })

  await assert.rejects(hub.install(['../evil']), /非法技能名/)
  await assert.rejects(hub.install(['not-in-catalog']), /不在来源目录里/)
  await assert.rejects(hub.toggle('..', true), /非法技能名/)
  await assert.rejects(hub.preview(''), /非法技能名/)
  assert.equal(await isDirectory(join(home, 'skills', 'not-in-catalog')), false)
})

test('未托管的同名目录：拒绝覆盖，可接管后卸载', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const unmanaged = join(home, 'skills', 'canvas-design')
  await mkdir(unmanaged, { recursive: true })
  await writeFile(join(unmanaged, 'SKILL.md'), '# 用户手工放的\n', 'utf8')

  const hub = makeHub(home, { archives })
  await assert.rejects(hub.install(['canvas-design']), /接管/)
  await assert.rejects(hub.remove('canvas-design'), /不是本插件安装的/)
  await assert.rejects(hub.toggle('canvas-design', false), /未托管/)

  const before = await hub.snapshot()
  const row = before.skills.find((skill) => skill.name === 'canvas-design')
  assert.equal(row.unmanaged, true)
  assert.equal(row.installed, true)

  await hub.adopt('canvas-design')
  const adopted = (await hub.snapshot()).skills.find((skill) => skill.name === 'canvas-design')
  assert.equal(adopted.unmanaged, false)
  assert.equal(adopted.managed, true)

  await hub.remove('canvas-design')
  assert.equal(await isDirectory(unmanaged), false)
})

test('开关：目录在 skills 与 store 之间移动，状态与磁盘一致', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])

  await hub.toggle('pdf', false)
  assert.equal(await isDirectory(join(home, 'skills', 'pdf')), false)
  assert.equal(await isDirectory(join(home, 'anthropic-skills', 'store', 'pdf')), true)
  let row = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.enabled, false)
  assert.equal(row.installed, true)
  assert.equal(row.missing, false)

  await hub.toggle('pdf', true)
  assert.equal(await isDirectory(join(home, 'skills', 'pdf')), true)
  assert.equal(await isDirectory(join(home, 'anthropic-skills', 'store', 'pdf')), false)
  row = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.enabled, true)

  // 重复启用应当报“已在目标位置”，而不是默默成功。
  await assert.rejects(hub.toggle('pdf', true), /已在启用位置/)
})

test('目录被手工挪走：显示缺失，可重新安装', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])
  await rm(join(home, 'skills', 'pdf'), { recursive: true, force: true })

  let row = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.missing, true)
  assert.equal(row.installed, false)

  await hub.install(['pdf'])
  row = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.missing, false)
  assert.equal(row.installed, true)
})

test('更新：按远程 sha 判断，停用中的技能更新后仍停用', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const shaRef = { sha: 'a'.repeat(40), archive: 'a' }
  const hub = makeHub(home, { archives, shaRef })

  // 先建立基线，安装时才会记下 sha。
  await hub.check()
  await hub.install(['pdf', 'canvas-design'])
  await hub.toggle('canvas-design', false)

  // 模拟来源有了新 commit。
  shaRef.sha = 'b'.repeat(40)
  shaRef.archive = 'b'
  const checked = await hub.check()
  assert.equal(checked.changed, true)

  const snap = await hub.snapshot()
  assert.equal(snap.counts.updatable, 2)

  const result = await hub.update()
  assert.deepEqual(result.installed.sort(), ['canvas-design', 'pdf'])
  assert.equal(await readFile(join(home, 'skills', 'pdf', 'extra.txt'), 'utf8'), 'pdf B')
  assert.equal(
    await readFile(join(home, 'anthropic-skills', 'store', 'canvas-design', 'extra.txt'), 'utf8'),
    'canvas-design B',
  )

  const canvas = (await hub.snapshot()).skills.find((skill) => skill.name === 'canvas-design')
  assert.equal(canvas.enabled, false, '停用状态不能被一次更新改掉')
  assert.equal(canvas.sha, 'b'.repeat(40))
})

test('更新未安装的技能会被明确拒绝', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await assert.rejects(hub.update(['pdf']), /还没有安装/)
  await assert.rejects(hub.update(), /还没有安装任何技能/)
})

test('重装“目录缺失”的停用技能，仍然保持停用', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])
  await hub.toggle('pdf', false)
  // 模拟目录被手工删掉：界面这时给的是“重新安装”，走的是 install 分支。
  await rm(join(home, 'anthropic-skills', 'store', 'pdf'), { recursive: true, force: true })

  const before = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(before.missing, true)

  await hub.install(['pdf'])
  const after = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(after.missing, false)
  assert.equal(after.enabled, false, '用户停用过的技能不能被重装悄悄启用')
  assert.equal(await isDirectory(join(home, 'anthropic-skills', 'store', 'pdf')), true)
})

test('autoUpdate 必须显式给布尔值，缺会展成错误而不是静默关闭', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.setAutoUpdate(true)
  await assert.rejects(hub.setAutoUpdate(undefined), /布尔值/)
  await assert.rejects(hub.setAutoUpdate('yes'), /布尔值/)
  assert.equal((await hub.snapshot()).autoUpdate, true, '非法调用不能改掉用户设置')
})

test('自动更新 tick：关闭时跳过、忙碌时跳过、有变化才更新', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const shaRef = { sha: 'a'.repeat(40), archive: 'a' }
  const hub = makeHub(home, { archives, shaRef })

  await hub.setAutoUpdate(false)
  assert.deepEqual(await hub.autoUpdateTick(), { skipped: 'disabled' })

  await hub.setAutoUpdate(true)
  await hub.check()
  await hub.install(['pdf'])
  // sha 未变：不应产生更新动作。
  assert.deepEqual((await hub.autoUpdateTick()).updated, [])

  shaRef.sha = 'd'.repeat(40)
  shaRef.archive = 'b'
  const ticked = await hub.autoUpdateTick()
  assert.deepEqual(ticked.updated, ['pdf'])
  assert.equal(await readFile(join(home, 'skills', 'pdf', 'extra.txt'), 'utf8'), 'pdf B')
})

test('预览：启用与停用两处都能读', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])

  const enabled = await hub.preview('pdf')
  assert.equal(enabled.where, 'skills')
  assert.equal(enabled.truncated, false)
  assert.match(enabled.text, /version A/)

  await hub.toggle('pdf', false)
  const disabled = await hub.preview('pdf')
  assert.equal(disabled.where, 'store')

  await assert.rejects(hub.preview('frontend-design'), /没有可预览的内容/)
})

test('预览：超过 400 KB 会截断，且不切出半个汉字', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])

  // 刻意让截断点落在三字节汉字中间：400 KB 减去半个字符。
  const limit = 400 * 1024
  const body = '# 超长\n\n' + '技'.repeat(Math.ceil((limit + 2) / 3))
  const file = join(home, 'skills', 'pdf', 'SKILL.md')
  await writeFile(file, body, 'utf8')

  const preview = await hub.preview('pdf')
  assert.equal(preview.truncated, true, '应标记为已截断')
  assert.ok(preview.bytes > limit, 'bytes 应是真实文件大小')
  assert.ok(Buffer.byteLength(preview.text) <= limit, '截断后不应超过上限')
  assert.equal(preview.text.includes('\uFFFD'), false, '不能留下残缺字符')
})

test('冲突：其他插件同名算冲突，自己装的那份不算', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, {
    archives,
    listAvailable: async () => [{ name: 'pdf', provider: 'other-plugin' }],
  })

  await hub.install(['pdf'])
  let row = (await hub.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.ok(row.conflict, '注册表里另有同名技能，应判为冲突')
  assert.equal(row.conflict.exact, true)
  assert.match(row.conflict.summary, /other-plugin/)

  // 去掉注册表来源后，只剩自己装的那份，不应再自我报警。
  const clean = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: fakeHttp(archives, { sha: '', archive: 'a' }),
  })
  row = (await clean.snapshot()).skills.find((skill) => skill.name === 'pdf')
  assert.equal(row.conflict, null)
})

test('冲突：下划线写法视为近似同名', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  await mkdir(join(home, 'skills', 'canvas_design'), { recursive: true })

  const hub = makeHub(home, { archives })
  const row = (await hub.snapshot()).skills.find((skill) => skill.name === 'canvas-design')
  assert.ok(row.conflict)
  assert.equal(row.conflict.exact, false)
  assert.match(row.conflict.summary, /来源写法 canvas_design/)

  const report = await hub.conflicts()
  assert.equal(report.count, 1)
})

test('损坏的 state.json：留档后以空状态继续', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])

  const statePath = join(home, 'anthropic-skills', 'state.json')
  await writeFile(statePath, '{ 这不是 JSON', 'utf8')

  const fresh = makeHub(home, { archives })
  const snap = await fresh.snapshot()
  assert.equal(snap.ok, true)
  assert.equal(snap.counts.installed, 0)
  const names = await readdir(join(home, 'anthropic-skills'))
  assert.ok(names.some((name) => name.startsWith('state.json.broken-')), '损坏文件应留档')
})

test('状态落盘是合法 JSON，且不残留临时文件', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const shaRef = { sha: 'c'.repeat(40), archive: 'a' }
  const hub = makeHub(home, { archives, shaRef })
  await hub.install(['pdf'])
  await hub.toggle('pdf', false)
  await hub.toggle('pdf', true)
  await hub.check()

  const state = await readState(home)
  assert.equal(state.version, 1)
  assert.equal(typeof state.skills.pdf.updatedAt, 'number')

  const entries = await readdir(join(home, 'anthropic-skills'))
  assert.equal(entries.some((name) => name.endsWith('.tmp')), false)
})

/** 只有 API 会失败、atom 也拿不到内容的 http 层。 */
function offlineHttp({ status }) {
  return {
    downloadFile: async () => {},
    extractTarGz: async () => {},
    probeUrl: async () => ({ ok: false, status: 0, elapsed: 5_000, bytes: 0 }),
    fetchJson: async () => { throw new HttpError('GitHub 接口被限流', { status }) },
    fetchText: async () => { throw new Error('网络不可达') },
  }
}

test('GitHub 限流时给出可操作的提示，且不改状态', async (t) => {
  const home = await makeHome(t)
  const hub = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: offlineHttp({ status: 403 }),
  })

  await hub.setAutoUpdate(true)
  const before = await readState(home)
  await assert.rejects(hub.check(), /限流/)
  const after = await readState(home)
  assert.equal(after.remoteSha, '')
  assert.equal(after.checkedAt, before.checkedAt)
})

test('上游错误映射成限流状态码，而不是 500', async (t) => {
  const home = await makeHome(t)
  const hub = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: offlineHttp({ status: 429 }),
  })
  await assert.rejects(hub.check(), (error) => {
    assert.equal(statusOf(error), 429)
    return true
  })
})

test('state.json 丢失时从 .bak 恢复记账', async (t) => {  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })
  await hub.install(['pdf'])

  const statePath = join(home, 'anthropic-skills', 'state.json')
  const text = await readFile(statePath, 'utf8')
  await writeFile(`${statePath}.bak`, text, 'utf8')
  await rm(statePath, { force: true })

  const restored = makeHub(home, { archives })
  const snap = await restored.snapshot()
  assert.equal(snap.counts.installed, 1, '应能从 .bak 读回记账')
  assert.equal(await readFile(statePath, 'utf8'), text, '恢复后应写回正式文件')
})

test('一键安装推荐：只装推荐评级里还没装的，已装的跳过', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const hub = makeHub(home, { archives })

  // 先手动装一个推荐技能，一键安装应当把它算作“跳过”而不是重下。
  await hub.install(['pdf'])

  const result = await hub.installRecommended()
  // 夹具里只有 pdf / canvas-design / frontend-design 三个技能目录，其余推荐技能会失败。
  assert.ok(result.installed.includes('canvas-design'))
  assert.ok(result.installed.includes('frontend-design'))
  assert.equal(result.installed.includes('pdf'), false, '已安装的不应重复下载')
  assert.ok(result.skipped.some((item) => item.name === 'pdf' && item.reason === '已安装'))
  // 来源里缺目录的推荐技能要被记为失败，而不是让整批中断。
  assert.ok(result.failed.length > 0)
  assert.ok(await isDirectory(join(home, 'skills', 'canvas-design')))
})

test('一键安装推荐：全都装好后不再下载，全部计入跳过', async (t) => {
  const home = await makeHome(t)
  // 直接铺好“所有推荐技能都已安装”的现场：目录 + 记账，验证不会再触发下载。
  const recommended = ['pdf', 'canvas-design', 'frontend-design', 'web-artifacts-builder',
    'theme-factory', 'algorithmic-art', 'doc-coauthoring', 'mcp-builder']
  const skills = {}
  for (const name of recommended) {
    const directory = join(home, 'skills', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `# ${name}\n`, 'utf8')
    skills[name] = { installed: true, enabled: true, sha: '', ref: 'main', source: 'anthropics/skills' }
  }
  await mkdir(join(home, 'anthropic-skills'), { recursive: true })
  await writeFile(
    join(home, 'anthropic-skills', 'state.json'),
    JSON.stringify({ version: 1, autoUpdate: true, remoteSha: '', checkedAt: 0, skills }),
    'utf8',
  )

  let downloaded = 0
  const hub = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: {
      downloadFile: async () => { downloaded += 1 },
      extractTarGz: async () => {},
      probeUrl: async () => ({ ok: true, status: 206, elapsed: 100, bytes: 16_384 }),
      fetchJson: async () => ({ sha: '' }),
      fetchText: async () => ({ status: 200, body: '' }),
    },
  })

  const result = await hub.installRecommended()
  assert.deepEqual(result.installed, [])
  assert.equal(result.failed.length, 0)
  assert.equal(result.skipped.length, recommended.length)
  assert.equal(downloaded, 0, '都已经装好就不该再下载整仓库')
})

test('一键安装推荐：未托管的同名目录要被跳过而不是让整批失败', async (t) => {
  const archives = await buildArchives(t)
  const home = await makeHome(t)
  const unmanaged = join(home, 'skills', 'canvas-design')
  await mkdir(unmanaged, { recursive: true })
  await writeFile(join(unmanaged, 'SKILL.md'), '# 用户自备\n', 'utf8')

  const hub = makeHub(home, { archives })
  const result = await hub.installRecommended()
  assert.ok(result.skipped.some((item) => item.name === 'canvas-design' && /未托管/.test(item.reason)))
  assert.equal(result.installed.includes('canvas-design'), false)
  // 用户自备的内容不能被覆盖
  assert.equal(await readFile(join(unmanaged, 'SKILL.md'), 'utf8'), '# 用户自备\n')
})

test('check：API 不通时退回 atom feed 取 commit', async (t) => {
  const home = await makeHome(t)
  const sha = 'e'.repeat(40)
  const hub = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: {
      downloadFile: async () => {},
      extractTarGz: async () => {},
      // 直连 probe 最快，atom 也走直连。
      probeUrl: async (url) => ({ ok: true, status: 206, elapsed: url.startsWith('https://codeload.') ? 10 : 900, bytes: 16_384 }),
      fetchJson: async () => { throw new HttpError('连不上 api.github.com') },
      fetchText: async () => ({
        status: 200,
        body: `<feed><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry></feed>`,
      }),
    },
  })

  const checked = await hub.check()
  assert.equal(checked.sha, sha)
  assert.match(checked.via, /atom|GitHub|直连/i)
  assert.equal((await readState(home)).remoteSha, sha)
})

test('check：atom 也是 200 错误页时不能误判成有 commit', async (t) => {
  const home = await makeHome(t)
  const hub = createHub({
    config: { home },
    logger: QUIET,
    listAvailable: async () => [],
    http: {
      downloadFile: async () => {},
      extractTarGz: async () => {},
      probeUrl: async () => ({ ok: true, status: 206, elapsed: 100, bytes: 16_384 }),
      fetchJson: async () => { throw new HttpError('连不上') },
      fetchText: async () => ({ status: 200, body: '<html><body>请稍后再试</body></html>' }),
    },
  })
  // 先落一次盘，才能确认失败时状态没被改。
  await hub.setAutoUpdate(true)
  const before = await readState(home)
  await assert.rejects(hub.check(), /拿不到最新的 commit/)
  const after = await readState(home)
  assert.equal(after.remoteSha, '')
  assert.equal(after.checkedAt, before.checkedAt)
})
