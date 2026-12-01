/**
 * 加速地址解析器测试。
 *
 * 全部用假 http 层，验证的是“决策逻辑”：
 * 探测失败的站点要被淘汰、慢的排后面、上次成功的要被提到最前、
 * 下载失败要自动换下一个、全失败要给可读错误。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HubError } from '../lib/errors.js'
import { DEFAULT_MIRRORS, DIRECT_ID, createMirrorResolver } from '../lib/mirror.js'

const QUIET = { info() {}, warn() {}, error() {} }
const TARBALL = 'https://codeload.github.com/anthropics/skills/tar.gz/main'

/** @param {Record<string, {ok?: boolean, elapsed?: number}>} behaviour */
function fakeHttp(behaviour, { failDownloadFor = [] } = {}) {
  const downloaded = []
  // 加速站的 URL 里包含原始地址，所以必须优先按前缀匹配，不能只看 includes。
  const hostOf = (url) => {
    const keys = Object.keys(behaviour)
    return keys.find((host) => url.startsWith(host)) ?? keys.find((host) => url.includes(host))
  }
  const failOf = (url) => failDownloadFor.find((host) => url.startsWith(host))
  return {
    downloaded,
    async probeUrl(url) {
      const key = hostOf(url)
      const plan = key === undefined ? { ok: false, elapsed: 99_999 } : behaviour[key]
      return {
        ok: plan.ok !== false,
        status: plan.ok === false ? 0 : 206,
        elapsed: plan.elapsed ?? 1000,
        bytes: plan.ok === false ? 0 : 16_384,
      }
    },
    async downloadFile(url, destination) {
      if (failOf(url) !== undefined) throw new Error(`模拟失败：${url}`)
      downloaded.push(url)
      return destination
    },
  }
}

test('探测：排除不通的站点，按耗时排序', async () => {
  const http = fakeHttp({
    'https://codeload.github.com': { ok: false, elapsed: 60_000 },
    'https://gh-proxy.com/': { ok: true, elapsed: 1_500 },
    'https://ghfast.top/': { ok: true, elapsed: 900 },
    'https://ghproxy.net/': { ok: false, elapsed: 5_000 },
  })
  const resolver = createMirrorResolver({ http, logger: QUIET })

  const list = await resolver.candidatesFor(TARBALL)
  assert.equal(list[0].label, 'ghfast.top', '最快的应排第一')
  assert.equal(list[1].label, 'gh-proxy.com')
  assert.equal(list.some((item) => item.id === DIRECT_ID), false, '直连探测失败应被淘汰')
  assert.equal(list.some((item) => item.label === 'ghproxy.net'), false, '不通的站点应被淘汰')
  // 加速站的候选地址是前缀拼接出来的。
  assert.ok(list[0].url.startsWith('https://ghfast.top/https://codeload.github.com/'))
})

test('探测：全部失败时退回完整候选列表，交给下载阶段逐个试', async () => {
  const http = fakeHttp({})
  const resolver = createMirrorResolver({ http, logger: QUIET })
  const list = await resolver.candidatesFor(TARBALL)
  assert.equal(list.length, DEFAULT_MIRRORS.length + 1)
  assert.equal(list[0].id, DIRECT_ID)
})

test('下载：第一个成功即返回，并记住该地址排到下次最前', async () => {
  const http = fakeHttp({
    'https://codeload.github.com': { ok: true, elapsed: 3_000 },
    'https://ghfast.top/': { ok: true, elapsed: 900 },
  })
  const resolver = createMirrorResolver({ http, logger: QUIET })

  const first = await resolver.download(TARBALL, 'x.tgz')
  assert.equal(first.candidate.label, 'ghfast.top')
  assert.equal(first.changed, true)
  assert.equal(resolver.status().label, 'ghfast.top')

  // 第二次不再重新探测：直接沿用记住的地址。
  const second = await resolver.download(TARBALL, 'x.tgz')
  assert.equal(second.candidate.label, 'ghfast.top')
  assert.equal(second.changed, false, '地址没变就不该触发写盘')
})

test('下载：记住的地址失效会自动换下一个并更新记录', async () => {
  const http = fakeHttp(
    {
      'https://codeload.github.com': { ok: true, elapsed: 3_000 },
      'https://ghfast.top/': { ok: true, elapsed: 900 },
    },
    { failDownloadFor: ['https://ghfast.top/'] },
  )
  const resolver = createMirrorResolver({ http, logger: QUIET })

  const result = await resolver.download(TARBALL, 'x.tgz')
  assert.equal(result.candidate.id, DIRECT_ID)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].label, /ghfast/)
  assert.equal(resolver.status().id, DIRECT_ID)
})

test('下载：全部地址失败时给出可操作的中文错误', async () => {
  const http = {
    async probeUrl() { return { ok: true, status: 206, elapsed: 100, bytes: 16_384 } },
    async downloadFile() { throw new Error('连接被重置') },
  }
  const resolver = createMirrorResolver({ http, logger: QUIET, config: { mirrors: ['https://only.example/'] } })
  await assert.rejects(resolver.download(TARBALL, 'x.tgz'), (error) => {
    assert.ok(error instanceof HubError)
    assert.equal(error.status, 502)
    assert.match(error.message, /加速地址/)
    return true
  })
})

test('配置：off 只走直连，fixed 只走指定前缀', async () => {
  const http = fakeHttp({ 'https://codeload.github.com': { ok: true, elapsed: 100 } })

  const off = createMirrorResolver({ http, logger: QUIET, config: { mirror: 'off' } })
  const offList = await off.candidatesFor(TARBALL)
  assert.deepEqual(offList.map((item) => item.id), [DIRECT_ID])
  assert.equal(offList[0].url, TARBALL)

  const fixed = createMirrorResolver({ http, logger: QUIET, config: { mirror: 'https://my.mirror.example' } })
  const fixedList = await fixed.candidatesFor(TARBALL)
  assert.equal(fixedList.length, 1)
  assert.equal(fixedList[0].url, 'https://my.mirror.example/https://codeload.github.com/anthropics/skills/tar.gz/main')
  assert.equal(fixed.status().mode, 'fixed')
})

test('配置：自定义 mirrors 覆盖内置列表', async () => {
  const http = fakeHttp({ 'https://a.example/': { ok: true, elapsed: 200 } })
  const resolver = createMirrorResolver({
    http,
    logger: QUIET,
    config: { mirrors: ['https://a.example', 'https://b.example'] },
  })
  const list = await resolver.candidatesFor(TARBALL)
  // 只有探测通过的 a.example（b.example 在假 http 里返回失败），直连也失败。
  assert.equal(list.length, 1)
  assert.equal(list[0].url, 'https://a.example/https://codeload.github.com/anthropics/skills/tar.gz/main')
})

test('seed：重启后沿用上次成功的地址', async () => {
  const http = fakeHttp({ 'https://gh-proxy.com/': { ok: true, elapsed: 1_200 } })
  const resolver = createMirrorResolver({ http, logger: QUIET })
  resolver.seed({ id: 'gh-proxy.com', label: 'gh-proxy.com', checkedAt: 123 })
  assert.equal(resolver.status().label, 'gh-proxy.com')
  assert.equal(resolver.status().checkedAt, 123)

  const list = await resolver.candidatesFor(TARBALL)
  assert.equal(list[0].label, 'gh-proxy.com')
})

test('probe：强制重新探测并返回候选顺序', async () => {
  let call = 0
  const resolver = createMirrorResolver({
    logger: QUIET,
    http: {
      async probeUrl(url) {
        call += 1
        return { ok: url.includes('ghfast.top'), status: 206, elapsed: 500, bytes: 16_384 }
      },
      async downloadFile() {},
    },
  })
  const outcome = await resolver.probe(TARBALL)
  assert.ok(call > 0)
  assert.deepEqual(outcome.candidates, ['ghfast.top'])
  assert.equal(outcome.probing, false)
})
