/**
 * 文件系统原语。
 *
 * 这里只放与业务无关、可单独测试的操作。两条纪律贯穿全文件：
 * 1. 任何覆盖已存在目录的动作都先落到同盘暂存目录，成功后再改名替换，
 *    这样 cp 中途失败不会留下半个技能；
 * 2. 所有路径判断都走 resolve + relative，不手写分隔符，Windows 盘符不同
 *    时 relative 会返回绝对路径，正好可以用来判定“不在根内”。
 */
import { cp, mkdir, open, readdir, readFile, rename, rmdir, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** 技能名白名单：不允许点开头，杜绝 `..`、隐藏目录与路径分隔符。 */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i

/** 暂存目录名，以点开头，技能清单扫描会自动跳过。 */
export const STAGING_DIR = '.anthropic-skills-staging'

/** ENOENT 之类的“本来就不存在”，调用方通常可以直接忽略。 */
export function isMissing(error) {
  return error?.code === 'ENOENT'
}

/** 路径是否存在（任何类型）。 */
export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 是否是目录；不存在或无权访问都返回 false。 */
export async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** 尽力删除，失败不抛错：清理是尽力而为，不应该掩盖主流程的异常。 */
export async function removeQuietly(path) {
  try {
    await rm(path, { recursive: true, force: true })
  } catch {
    /* 忽略：文件被占用时下次覆盖会再试 */
  }
}

/**
 * 目录内文件数与总字节数，用于面板展示。
 * 用显式栈而不是递归，避免深层目录把调用栈打满；符号链接直接跳过，防止绕出根目录。
 */
export async function walkStats(root) {
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(path)
      } else if (entry.isFile()) {
        files += 1
        try {
          bytes += (await stat(path)).size
        } catch {
          /* 统计失败不影响安装 */
        }
      }
    }
  }
  return { files, bytes }
}

/**
 * 移动目录；rename 跨卷或权限不足时退化为复制后删除。
 * 只有在确认 rename 这类可恢复错误时才降级，避免把真正的失败吞掉。
 */
export async function moveDirectory(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
    return
  } catch (error) {
    const recoverable = error?.code === 'EXDEV' || error?.code === 'EPERM' || error?.code === 'EACCES'
    if (!recoverable) throw error
  }
  await copyDirectory(from, to)
  await removeQuietly(from)
}

/** cp 的薄封装：Windows 上杀毒软件可能短暂占用文件，重试几次再放弃。 */
export async function copyDirectory(from, to, { attempts = 3 } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await cp(from, to, { recursive: true, force: true, errorOnExist: false })
      return
    } catch (error) {
      lastError = error
      if (attempt === attempts) break
      await new Promise((done) => setTimeout(done, 120 * attempt))
    }
  }
  throw lastError
}

/**
 * 用 source 的内容原子替换 target。
 *
 * 步骤：复制到同盘暂存区 → 旧目录挪进回收位 → 新目录改名就位 → 删除回收位。
 * target 要么是旧的完整版本，要么是新的完整版本；失败路径必须把磁盘恢复原状，
 * 因此任何一步出错都要清理暂存区，回滚本身失败则把回收位路径写进错误里交给用户。
 */
export async function replaceDirectory(source, target, stagingRoot = join(dirname(target), STAGING_DIR)) {
  const token = randomUUID()
  const staging = join(stagingRoot, token)
  const trash = join(stagingRoot, `${token}.old`)
  try {
    await mkdir(staging, { recursive: true })
    await copyDirectory(source, staging)
  } catch (error) {
    // 复制阶段失败：目标从未被碰过，只需要清掉半拷贝，不让它烂在技能目录里。
    await removeQuietly(staging)
    await pruneEmptyDir(stagingRoot)
    throw error
  }

  const hadTarget = await pathExists(target)
  if (!hadTarget) {
    try {
      await moveDirectory(staging, target)
    } catch (error) {
      await removeQuietly(staging)
      await pruneEmptyDir(stagingRoot)
      throw error
    }
    await pruneEmptyDir(stagingRoot)
    return
  }

  await moveDirectory(target, trash)
  try {
    await moveDirectory(staging, target)
  } catch (error) {
    // 换新失败：把旧版本挪回原位，保持可用状态，并清掉没就位的暂存副本。
    try {
      await moveDirectory(trash, target)
    } catch (rollbackError) {
      throw new Error(
        `${error?.message ?? error}；旧版本回滚也失败了，原始目录仍在 ${trash}，请手工移回 ${target}`,
        { cause: rollbackError },
      )
    }
    await removeQuietly(staging)
    await pruneEmptyDir(stagingRoot)
    throw error
  }
  await removeQuietly(trash)
  await pruneEmptyDir(stagingRoot)
  return undefined
}

/** 空目录就删掉；非空或不存在都静默跳过（并发替换时这里可能还有别人的暂存）。 */
async function pruneEmptyDir(path) {
  try {
    await rmdir(path)
  } catch {
    /* ENOTEMPTY / ENOENT：属于正常情况 */
  }
}

/**
 * 清理上次异常退出留下的暂存目录。
 * 以点开头命名，技能清单扫描本来就会跳过它们，这里只是别让磁盘越积越多。
 */
export async function cleanStaging(stagingRoot) {
  let entries
  try {
    entries = await readdir(stagingRoot, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    await removeQuietly(join(stagingRoot, entry.name))
    removed += 1
  }
  if (removed > 0) await removeQuietly(stagingRoot)
  return removed
}

/**
 * 判断 candidate 是否位于 root 之内（含 root 本身）。
 * 用 path.relative 判定，兼容 Windows 的大小写与盘符差异。
 */
export function isInside(root, candidate) {
  if (typeof root !== 'string' || typeof candidate !== 'string') return false
  if (root === '' || candidate === '') return false
  const rel = relative(resolve(root), resolve(candidate))
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** 技能名校验；不通过直接抛中文错误，routes 会映射成 400。 */export function assertSkillName(name) {
  if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) {
    throw new Error(`非法技能名：${typeof name === 'string' ? name : String(name)}`)
  }
  return name
}

/**
 * 读取文本文件的前 maxBytes 字节。
 * SKILL.md 可能被塞进很大的附件，这里先 stat 再只读需要的部分，避免整文件进内存。
 * @returns {Promise<{ text: string, bytes: number, truncated: boolean }>}
 */
export async function readTextHead(path, maxBytes) {
  const info = await stat(path)
  const size = info.size
  if (size <= maxBytes) {
    const text = await readFile(path, 'utf8')
    return { text, bytes: Buffer.byteLength(text), truncated: false }
  }
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
    // 截断点可能落在多字节字符中间：往前找到最后一个起始字节，
    // 如果它需要的长度超过了剩余字节，就把这个残缺字符整体去掉。
    let end = bytesRead
    let lead = end - 1
    while (lead >= 0 && end - lead <= 4 && (buffer[lead] & 0b1100_0000) === 0b1000_0000) lead -= 1
    if (lead >= 0) {
      const first = buffer[lead]
      const needed = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1
      if (lead + needed > end) end = lead
    }
    const text = buffer.subarray(0, end).toString('utf8')
    return { text, bytes: size, truncated: true }
  } finally {
    await handle.close()
  }
}

/**
 * 原子写 JSON：先写临时文件再改名，进程崩溃时不会留下半个 state.json。
 * 内容统一以换行结尾、两空格缩进，方便人直接看和 diff。
 *
 * Windows 上目标文件被短暂占用时 rename 会失败，这时改成
 * “旧文件 → .bak → 新文件就位 → 删 .bak”：任何时刻磁盘上都有一份可用的 JSON，
 * 最坏情况也只是留下一个 .bak，读侧会拿它兜底（见 state.js）。
 */
export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  const backup = `${path}.bak`
  const text = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(temporary, text, 'utf8')
  try {
    await rename(temporary, path)
  } catch {
    try {
      await rm(backup, { force: true })
      if (await pathExists(path)) await rename(path, backup)
      await rename(temporary, path)
      await removeQuietly(backup)
    } catch (error) {
      // 新内容没写进去：尽量把备份还原成正式文件，再把临时文件清掉。
      if (!(await pathExists(path)) && (await pathExists(backup))) {
        await rename(backup, path).catch(() => {})
      }
      await removeQuietly(temporary)
      throw error
    }
  }
}
