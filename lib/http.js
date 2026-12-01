/**
 * Download helpers.
 *
 * Windows' bundled curl uses Schannel: when the certificate revocation list is
 * unreachable the handshake fails outright (curl 35 CRYPT_E_NO_REVOCATION_CHECK),
 * which is the normal case behind a constrained network. `--ssl-no-revoke` is a
 * Schannel-only flag, so it is added on win32 only.
 */
import { spawn } from 'node:child_process'

const isWindows = process.platform === 'win32'

/** Run a program to completion; resolves stdout, rejects on a nonzero exit. */
export function runProgram(command, args, { cwd, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new Error(`无法启动 ${command}：${error.message}`))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(reject, new Error(`${command} 超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.once('error', (error) => finish(reject, new Error(`无法启动 ${command}：${error.message}`)))
    child.once('exit', (code) => {
      if (code === 0) finish(resolve, { stdout, stderr })
      else finish(reject, new Error(`${command} 退出码 ${code}：${(stderr || stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`))
    })
  })
}

function baseArgs() {
  const args = ['-L', '--fail', '--silent', '--show-error', '--retry', '3', '--retry-delay', '2', '--connect-timeout', '30']
  return isWindows ? ['--ssl-no-revoke', ...args] : args
}

const curlCommand = isWindows ? 'curl.exe' : 'curl'

/** Download a URL to a file. */
export async function downloadFile(url, destination, { timeoutMs = 300_000 } = {}) {
  await runProgram(curlCommand, [...baseArgs(), '-o', destination, url], { timeoutMs })
  return destination
}

/** GET a URL and parse the body as JSON. */
export async function fetchJson(url, { timeoutMs = 30_000 } = {}) {
  const { stdout } = await runProgram(curlCommand, [...baseArgs(), url], { timeoutMs })
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`响应不是 JSON：${stdout.slice(0, 200)}`)
  }
}

/** Extract a .tar.gz into a directory with the platform's tar. */
export async function extractTarGz(archive, destination, { timeoutMs = 300_000 } = {}) {
  await runProgram('tar', ['-xzf', archive, '-C', destination], { timeoutMs })
}
