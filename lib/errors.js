/**
 * 错误约定。
 *
 * HubError 表示“用户能自己解决”的问题（名字不对、没安装、目录被占用），
 * 统一带 status，路由据此返回 4xx；其余异常都是 500，只进日志、不把内部细节回给页面。
 */

/** 业务错误：message 会直接展示给用户，因此必须是中文、可操作的说法。 */
export class HubError extends Error {
  constructor(message, { status = 400, code = '' } = {}) {
    super(message)
    this.name = 'HubError'
    this.status = status
    this.code = code
  }
}

/** 上游 HTTP 错误：GitHub API 返回 4xx/5xx 时使用。 */
export class HttpError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

/** 统一取错误文案，避免各处出现 `error?.message ?? error`。 */
export function messageOf(error, fallback = '未知错误') {
  if (error instanceof Error) return error.message || fallback
  if (typeof error === 'string' && error !== '') return error
  return fallback
}

/** 路由层状态码：业务错误用自带 status，上游错误映射成网关类状态，其余 500。 */
export function statusOf(error) {
  if (error instanceof HubError) return error.status
  if (error instanceof HttpError) {
    // 限流代表“现在做不了”，不是插件崩了；仓库不存在/分支写错是上游问题。
    if (error.status === 403 || error.status === 429) return 429
    if (error.status === 404) return 502
    return 502
  }
  return 500
}
