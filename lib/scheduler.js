/**
 * 自动更新的定时器。
 *
 * 用“跑完再排下一次”的链式 setTimeout，而不是 setInterval：
 * 下载可能比间隔还慢，setInterval 会让多个 tick 重叠；链式排期天然不会。
 * 每次间隔加 ±10% 抖动，避免多台机器在整点同时打 GitHub。
 */
export function createScheduler({
  intervalMs,
  firstDelayMs = 20_000,
  task,
  logger = console,
  random = Math.random,
}) {
  let stopped = false
  let timer = null

  function schedule(delay) {
    timer = setTimeout(run, delay)
    timer.unref?.()
  }

  function nextDelay() {
    // 0.9–1.1 倍，抖动只影响调度，不影响用户配置的语义。
    return Math.round(intervalMs * (0.9 + random() * 0.2))
  }

  async function run() {
    if (stopped) return
    try {
      await task()
    } catch (error) {
      logger?.warn?.(`anthropic-skills: 自动更新检查失败：${error?.message ?? error}`)
    } finally {
      if (!stopped) schedule(nextDelay())
    }
  }

  schedule(firstDelayMs)

  return {
    stop() {
      stopped = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
