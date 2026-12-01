/**
 * 外部命令与网络下载。
 *
 * 刻意不引入 npm 依赖：下载与解包都交给系统自带的 curl / tar，插件因此保持零依赖。
 *
 * Windows 的 curl 用 Schannel，证书吊销列表不可达时握手会直接失败
 * （curl 35 CRYPT_E_NO_REVOCATION_CHECK），这在受限网络里是常态，
 * 所以 win32 上自动加 `--ssl-no-revoke`；该参数只对 Schannel 有效，其他平台不加。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError, messageOf } from './errors.js'

const isWindows = process.platform === 'win32'
const CURL = isWindows ? 'curl.exe' : 'curl'
const TAR = 'tar'

/** 公共 curl 参数：跟随跳转、静默、限时、重试。 */
function baseArgs({ fail = true } = {}) {
  const args = [
    '-L',
    '--silent',
    '--show-error',
    '--retry', '3',
    '--retry-delay', '2',
    '--connect-timeout', '30',
  ]
  if (fail) args.push('--fail')
  if (isWindows) args.unshift('--ssl-no-revoke')
  return args
}

/** `-H key: value` 形式的请求头，值里的换行会被剔除，避免拼出额外头部。 */
function headerArgs(headers = {}) {
  const args = []
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || value === '') continue
    args.push('-H', `${key}: ${value.replace(/[\r\n]+/g, ' ')}`)
  }
  return args
}

/**
 * 运行外部命令直到结束。
 *
 * 默认非零退出即 reject；`tolerateExit: true` 时改为把退出码交给调用方判断，
 * 探活场景需要这个——超时（28）或大小超限（63）时 curl 仍然写好了 -w 输出。
 *
 * @returns {Promise<{ stdout: string, stderr: string, code?: number, signal?: string }>}
 */
export function runProgram(command, args, { cwd, timeoutMs = 180_000, tolerateExit = false } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new Error(`无法启动 ${command}：${messageOf(error)}`))
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (settle, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(reject, new Error(`${command} 超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', (error) => finish(reject, new Error(`无法启动 ${command}：${messageOf(error)}`)))
    // 用 close 而不是 exit：exit 触发时 stdio 可能还没读完，
    // fetchJson 依赖“最后一行是状态码”，截断会导致解析失败。
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish(resolve, { stdout, stderr, code: 0 })
        return
      }
      if (tolerateExit) {
        finish(resolve, { stdout, stderr, code: code ?? -1, signal: signal ?? '' })
        return
      }
      const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-3).join(' ')
      const reason = code === null ? `被信号 ${signal} 终止` : `退出码 ${code}`
      finish(reject, new Error(`${command} ${reason}${detail === '' ? '' : `：${detail}`}`))
    })
  })
}

/** 下载 URL 到本地文件；失败时 curl 已带 --fail，不会把错误页写成文件。 */
export async function downloadFile(url, destination, { timeoutMs = 300_000, headers = {}, maxTimeMs } = {}) {
  const args = [...baseArgs(), ...headerArgs(headers)]
  if (Number.isFinite(maxTimeMs) && maxTimeMs > 0) {
    args.push('--max-time', String(Math.ceil(maxTimeMs / 1000)))
    // 卡住的连接不要死等：低于 4 KB/s 持续 20 秒就断开，交给下一个候选地址。
    args.push('--speed-limit', '4096', '--speed-time', '20')
  }
  args.push('-o', destination, url)
  await runProgram(CURL, args, { timeoutMs })
  return destination
}

/**
 * GET 一个 URL，返回状态码与正文。
 *
 * 不用 `--fail`：GitHub 限流时返回 403 且正文里带说明，保留正文才能给出有用的提示。
 * 用 `--write-out` 把状态码附在正文最后一行，再从末尾切出来。
 */
export async function fetchText(url, { timeoutMs = 30_000, headers = {} } = {}) {
  const args = [...baseArgs({ fail: false }), ...headerArgs(headers), '--write-out', '\n%{http_code}', url]
  const { stdout } = await runProgram(CURL, args, { timeoutMs })
  const cut = stdout.lastIndexOf('\n')
  const status = Number(stdout.slice(cut + 1).trim())
  const body = cut >= 0 ? stdout.slice(0, cut) : ''
  return { status: Number.isInteger(status) ? status : 0, body }
}

/** GET 一个 URL 并解析 JSON；错误按 HTTP 语义分类，便于上层决定要不要换地址重试。 */
export async function fetchJson(url, { timeoutMs = 30_000, headers = {} } = {}) {
  const { status, body } = await fetchText(url, { timeoutMs, headers })

  if (!Number.isInteger(status) || status === 0) {
    throw new HttpError(`无法读取响应状态：${body.slice(0, 200)}`)
  }
  if (status === 403 || status === 429) {
    throw new HttpError('GitHub 接口被限流（未认证时每小时 60 次），稍后再试或设置 GITHUB_TOKEN 环境变量', { status })
  }
  if (status === 404) {
    throw new HttpError('GitHub 上找不到这个仓库或分支，请检查来源配置', { status })
  }
  if (status >= 400) {
    throw new HttpError(`GitHub 返回 HTTP ${status}：${body.trim().slice(0, 200)}`, { status })
  }

  try {
    return JSON.parse(body)
  } catch {
    throw new HttpError(`响应不是 JSON：${body.trim().slice(0, 200)}`, { status })
  }
}

/** 用系统 tar 解压 .tar.gz；调用方保证目标目录已存在且是临时目录。 */
export async function extractTarGz(archive, destination, { timeoutMs = 300_000 } = {}) {
  await runProgram(TAR, ['-xzf', archive, '-C', destination], { timeoutMs })
}

/**
 * 探测一个地址是否真的能把内容传下来。
 *
 * 为什么不只看 HEAD：实测有加速站 HEAD 返回 200、GET 却只有 195 字节的错误页；
 * 也有源站（codeload）忽略 Range，按小块请求会一直流式传输。
 * 所以这里真发一个带 Range 的 GET，并接受“超时但已经传够字节”的结果——
 * 那说明链路是通的，只是慢，后续下载会带速度下限兜底。
 *
 * 不抛异常：探测失败本身就是一种结论，调用方按 ok 字段排序即可。
 *
 * @returns {Promise<{ ok: boolean, status: number, elapsed: number, bytes: number }>}
 */
export async function probeUrl(url, { timeoutMs = 10_000, bytes = 16 * 1024 } = {}) {
  const sink = join(tmpdir(), `dsh-probe-${randomUUID()}.bin`)
  const started = Date.now()
  try {
    const { stdout } = await runProgram(CURL, [
      ...baseArgs({ fail: false }),
      '--range', `0-${bytes - 1}`,
      '--max-time', String(Math.max(3, Math.ceil(timeoutMs / 1000))),
      '-o', sink,
      '-w', '%{http_code} %{size_download}',
      url,
    ], { timeoutMs: timeoutMs + 5_000, tolerateExit: true })

    const [statusText, sizeText] = stdout.trim().split(/\s+/)
    const status = Number(statusText)
    const size = Number(sizeText)
    const elapsed = Date.now() - started
    const served = status === 200 || status === 206
    // 至少要拿到几 KB 才认，避免把“200 + 错误页”当成可用。
    return { ok: served && Number.isFinite(size) && size >= 4096, status, elapsed, bytes: Number.isFinite(size) ? size : 0 }
  } catch (error) {
    return { ok: false, status: 0, elapsed: Date.now() - started, bytes: 0, error: messageOf(error) }
  } finally {
    await rm(sink, { force: true }).catch(() => {})
  }
}

/** 供测试替换的默认实现；业务层只依赖这个形状，不直接 import 具体函数。 */
export const systemHttp = {
  runProgram,
  downloadFile,
  fetchJson,
  fetchText,
  probeUrl,
  extractTarGz,
}
