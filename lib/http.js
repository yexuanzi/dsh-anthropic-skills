/**
 * 外部命令与网络下载。
 *
 * 刻意不引入 npm 依赖：下载与解包都交给系统自带的 curl / tar，插件因此保持零依赖，
 * 装上就能在离线环境之外的机器上工作。
 *
 * Windows 的 curl 用 Schannel，证书吊销列表不可达时握手会直接失败
 * （curl 35 CRYPT_E_NO_REVOCATION_CHECK），这在受限网络里是常态，
 * 所以 win32 上自动加 `--ssl-no-revoke`；该参数只对 Schannel 有效，其他平台不加。
 */
import { spawn } from 'node:child_process'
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
 * 超时会先 kill，再以中文错误 reject；stderr 只取最后三行，足够定位问题又不会刷屏。
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function runProgram(command, args, { cwd, timeoutMs = 180_000 } = {}) {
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
        finish(resolve, { stdout, stderr })
        return
      }
      const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-3).join(' ')
      const reason = code === null ? `被信号 ${signal} 终止` : `退出码 ${code}`
      finish(reject, new Error(`${command} ${reason}${detail === '' ? '' : `：${detail}`}`))
    })
  })
}

/** 下载 URL 到本地文件；失败时 curl 已带 --fail，不会把错误页写成文件。 */
export async function downloadFile(url, destination, { timeoutMs = 300_000, headers = {} } = {}) {
  await runProgram(CURL, [...baseArgs(), ...headerArgs(headers), '-o', destination, url], { timeoutMs })
  return destination
}

/**
 * GET 一个 URL 并解析 JSON，同时保留 HTTP 状态码。
 *
 * 不用 `--fail`：GitHub 限流时返回 403 且正文里带说明，保留正文才能给出有用的提示。
 * 用 `--write-out` 把状态码附在正文最后一行的位置，再从末尾切出来。
 */
export async function fetchJson(url, { timeoutMs = 30_000, headers = {} } = {}) {
  const args = [...baseArgs({ fail: false }), ...headerArgs(headers), '--write-out', '\n%{http_code}', url]
  const { stdout } = await runProgram(CURL, args, { timeoutMs })
  const cut = stdout.lastIndexOf('\n')
  const status = Number(stdout.slice(cut + 1).trim())
  const body = cut >= 0 ? stdout.slice(0, cut) : ''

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

/** 供测试替换的默认实现；业务层只依赖这个形状，不直接 import 具体函数。 */
export const systemHttp = { runProgram, downloadFile, fetchJson, extractTarGz }
