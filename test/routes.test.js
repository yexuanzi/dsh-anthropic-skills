/**
 * 路由与工具的装配测试。
 *
 * 用一个假的 Cordis 上下文跑 apply()，直接调用注册出来的 handler，
 * 覆盖方法、内容类型、体积、未知动作这些传输层分支；业务正确性由 hub 测试保证。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { apply } from '../index.js'
import { ROUTE_ACTION, ROUTE_STATE } from '../lib/routes.js'
const QUIET = { info() {}, warn() {}, error() {} }

/** 极简响应对象：记录状态码、响应头与正文。 */
class FakeResponse {
  constructor() {
    this.statusCode = 0
    this.headers = {}
    this.chunks = []
    this.writableEnded = false
    this.destroyed = false
  }

  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value
  }

  end(chunk) {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
    this.writableEnded = true
  }

  get body() {
    return Buffer.concat(this.chunks).toString('utf8')
  }

  get json() {
    return JSON.parse(this.body)
  }
}

function fakeRequest(body, { method = 'POST', contentType = 'application/json' } = {}) {
  const payload = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)]
  const req = Readable.from(payload)
  req.method = method
  req.headers = contentType === null ? {} : { 'content-type': contentType }
  return req
}

/** 假的 Cordis 上下文：只实现被测代码真正用到的接口。 */
function createContext(home) {
  const routes = new Map()
  const tools = []
  const effects = []
  const ctx = {
    logger: QUIET,
    get(name) {
      if (name === 'webServer') {
        return {
          register(spec) {
            routes.set(spec.path, spec.handler)
            return () => routes.delete(spec.path)
          },
        }
      }
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'tools') {
        return {
          register(descriptor) {
            tools.push(descriptor)
            return () => {}
          },
        }
      }
      if (name === 'skills') return { list: async () => [] }
      if (name === 'workingDirectory') return { defaultDirectory: home }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }
  return { ctx, routes, tools, effects }
}

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-skills-routes-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const { ctx, routes, tools, effects } = createContext(home)
  // scheduler: false 让装配测试不启动会联网的定时器。
  await apply(ctx, { home, scheduler: false })
  t.after(() => { for (const dispose of effects) dispose() })
  return { home, routes, tools }
}

test('GET /state 返回完整快照', async (t) => {
  const { routes } = await setup(t)
  const res = new FakeResponse()
  await routes.get(ROUTE_STATE)(fakeRequest(undefined, { method: 'GET', contentType: null }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.skills.length, 19)
  assert.equal(res.headers['cache-control'], 'no-store')
})

test('动作路由：list 成功、未知动作与坏 JSON 返回 400', async (t) => {
  const { routes } = await setup(t)
  const action = routes.get(ROUTE_ACTION)

  const ok = new FakeResponse()
  await action(fakeRequest(JSON.stringify({ action: 'list' })), ok)
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.json.ok, true)
  assert.ok(ok.json.result.counts.total > 0)

  const unknown = new FakeResponse()
  await action(fakeRequest(JSON.stringify({ action: 'nope' })), unknown)
  assert.equal(unknown.statusCode, 400)
  assert.match(unknown.json.error, /未知操作/)

  const broken = new FakeResponse()
  await action(fakeRequest('{ 坏 JSON'), broken)
  assert.equal(broken.statusCode, 400)
  assert.match(broken.json.error, /合法 JSON/)

  const missingName = new FakeResponse()
  await action(fakeRequest(JSON.stringify({ action: 'enable' })), missingName)
  assert.equal(missingName.statusCode, 400)
  assert.match(missingName.json.error, /技能名/)

  // autoUpdate 缺参数必须是 400，不能静默关掉自动更新。
  const missingFlag = new FakeResponse()
  await action(fakeRequest(JSON.stringify({ action: 'autoUpdate' })), missingFlag)
  assert.equal(missingFlag.statusCode, 400)
  assert.match(missingFlag.json.error, /布尔值/)
})

test('动作路由：方法、内容类型与体积都有明确拒绝', async (t) => {
  const { routes } = await setup(t)
  const action = routes.get(ROUTE_ACTION)

  const wrongMethod = new FakeResponse()
  await action(fakeRequest(undefined, { method: 'GET', contentType: null }), wrongMethod)
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const wrongType = new FakeResponse()
  await action(fakeRequest('{}', { contentType: 'text/plain' }), wrongType)
  assert.equal(wrongType.statusCode, 415)

  const tooBig = new FakeResponse()
  await action(fakeRequest(Buffer.alloc(70 * 1024, 0x20)), tooBig)
  assert.equal(tooBig.statusCode, 413)
  assert.match(tooBig.json.error, /请求体过大/)

  const stateWrongMethod = new FakeResponse()
  await routes.get(ROUTE_STATE)(fakeRequest('{}', { method: 'POST' }), stateWrongMethod)
  assert.equal(stateWrongMethod.statusCode, 405)
})

test('工具注册：动作枚举与输出约定可用', async (t) => {
  const { tools } = await setup(t)
  assert.equal(tools.length, 1)
  const [tool] = tools
  assert.equal(tool.name, 'anthropic_skills')
  assert.ok(tool.parameters.properties.action.enum.includes('conflicts'))
  assert.equal(tool.output.schema.required.includes('summary'), true)

  const result = await tool.execute({ action: 'list' })
  assert.equal(result.ok, true)
  assert.match(result.summary, /共 19 个技能/)

  const failed = await tool.execute({ action: 'install' })
  assert.equal(failed.ok, false)
  assert.match(failed.summary, /失败/)
})

test('技能注册表：按多个候选目录查询并合并去重', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-skills-merge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const calls = []
  const { ctx } = createContext(home)
  const originalGet = ctx.get
  ctx.get = (name) => {
    if (name !== 'skills') return originalGet(name)
    return {
      async list(options = {}) {
        calls.push(options)
        // 带 cwd 时才会出现项目级技能；不带 cwd 只有用户级。
        return options.cwd === undefined
          ? [{ name: 'office', provider: 'filesystem', path: '/u/office/SKILL.md' }]
          : [{ name: 'pdf', provider: 'filesystem', path: '/p/pdf/SKILL.md' }, { name: 'office', provider: 'filesystem', path: '/u/office/SKILL.md' }]
      },
    }
  }
  const routes = new Map()
  ctx.get = ((get) => (name) => {
    if (name !== 'webServer') return get(name)
    return { register: (spec) => { routes.set(spec.path, spec.handler); return () => {} } }
  })(ctx.get)

  await apply(ctx, { home, scheduler: false })
  const res = new FakeResponse()
  await routes.get(ROUTE_STATE)(fakeRequest(undefined, { method: 'GET', contentType: null }), res)
  assert.equal(res.statusCode, 200)

  const rows = res.json.skills
  const pdf = rows.find((row) => row.name === 'pdf')
  // pdf 只出现在带 cwd 的那次查询里：证明项目级目录确实被问到了。
  assert.ok(pdf.conflict, '项目级同名技能应计为冲突')
  assert.match(pdf.conflict.summary, /文件系统另一处已有同名技能/)
  assert.ok(calls.some((options) => options.cwd !== undefined), '应带 cwd 查询')
  assert.ok(calls.some((options) => options.cwd === undefined), '也应查询用户级根')
  // 同一个来源在“带 cwd”和“不带 cwd”两次查询里都出现，不能算成两个冲突。
  assert.equal(pdf.conflict.sources.length, 1)

  const office = rows.find((row) => row.name === 'frontend-design')
  assert.equal(office.conflict, null, '没有同名来源时不应报冲突')
})
