/**
 * 定时调度器测试：确认 tick 不会重叠、异常不会终止后续调度、stop 后不再触发。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createScheduler } from '../lib/scheduler.js'

const QUIET = { info() {}, warn() {}, error() {} }

test('调度器串行执行，stop 后不再触发', async () => {
  let calls = 0
  let concurrent = 0
  let maxConcurrent = 0
  const scheduler = createScheduler({
    intervalMs: 20,
    firstDelayMs: 1,
    logger: QUIET,
    random: () => 0.5,
    task: async () => {
      calls += 1
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise((done) => setTimeout(done, 30))
      concurrent -= 1
    },
  })

  await new Promise((done) => setTimeout(done, 180))
  scheduler.stop()
  const stoppedAt = calls
  assert.ok(calls >= 2, `应至少执行两次，实际 ${calls}`)
  assert.equal(maxConcurrent, 1, '任务不能重叠')

  await new Promise((done) => setTimeout(done, 80))
  assert.equal(calls, stoppedAt, 'stop 之后不应再触发')
})

test('任务抛错不会终止调度', async () => {
  let calls = 0
  const scheduler = createScheduler({
    intervalMs: 10,
    firstDelayMs: 1,
    logger: QUIET,
    random: () => 0.5,
    task: async () => {
      calls += 1
      throw new Error('模拟失败')
    },
  })

  await new Promise((done) => setTimeout(done, 70))
  scheduler.stop()
  assert.ok(calls >= 2, `失败后仍应继续调度，实际 ${calls}`)
})
