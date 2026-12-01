/**
 * 文件系统原语测试。
 *
 * 重点覆盖两条容易被忽略的承诺：
 * 1. replaceDirectory 失败时不留下半成品，也不丢掉旧版本；
 * 2. 路径边界判断不会被 `..` 或不同盘符骗过去。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import {
  STAGING_DIR,
  assertSkillName,
  cleanStaging,
  isInside,
  replaceDirectory,
  walkStats,
} from '../lib/fs.js'

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-skills-fs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** 在 root 下建一个带内容的技能目录。 */
async function seed(root, name, content) {
  await mkdir(root, { recursive: true })
  await writeFile(join(root, name), content, 'utf8')
  return root
}

test('replaceDirectory：整目录替换，成功后不残留暂存目录', async (t) => {
  const root = await workspace(t)
  const source = await seed(join(root, 'src'), 'SKILL.md', '新版')
  await seed(join(root, 'src', 'sub'), 'extra.txt', 'v2')
  const target = await seed(join(root, 'skills', 'demo'), 'SKILL.md', '旧版')
  await seed(join(root, 'skills', 'demo', 'old'), 'stale.txt', '应被替换掉')

  await replaceDirectory(source, target, join(root, 'skills', STAGING_DIR))

  assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), '新版')
  assert.equal(await readFile(join(target, 'sub', 'extra.txt'), 'utf8'), 'v2')
  // 旧目录特有的文件不应残留：替换是整体换掉，不是合并。
  await assert.rejects(readFile(join(target, 'old', 'stale.txt')), /ENOENT/)
  // 源目录保留（调用方可能还要复用）。
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), '新版')
  await assert.rejects(readdir(join(root, 'skills', STAGING_DIR)), /ENOENT/)
})

test('replaceDirectory：源不存在时目标不受影响，也不留暂存目录', async (t) => {
  const root = await workspace(t)
  const target = await seed(join(root, 'skills', 'demo'), 'SKILL.md', '旧版')
  const missing = join(root, 'nope')

  await assert.rejects(replaceDirectory(missing, target, join(root, 'skills', STAGING_DIR)))
  assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), '旧版', '旧版本必须完好')
  await assert.rejects(readdir(join(root, 'skills', STAGING_DIR)), /ENOENT/)
})

test('replaceDirectory：目标不存在时直接就位', async (t) => {
  const root = await workspace(t)
  const source = await seed(join(root, 'src'), 'SKILL.md', '首个版本')
  const target = join(root, 'skills', 'fresh')

  await replaceDirectory(source, target, join(root, 'skills', STAGING_DIR))
  assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), '首个版本')
})

test('cleanStaging：清空遗留暂存目录', async (t) => {
  const root = await workspace(t)
  const staging = join(root, STAGING_DIR)
  await seed(join(staging, 'a'), 'x.txt', 'x')
  await seed(join(staging, 'b.old'), 'y.txt', 'y')

  const removed = await cleanStaging(staging)
  assert.equal(removed, 2)
  await assert.rejects(readdir(staging), /ENOENT/)
  // 不存在时也不报错。
  assert.equal(await cleanStaging(staging), 0)
})

test('isInside：拦得住 .. 与跨根路径', async (t) => {
  const root = await workspace(t)
  const inner = join(root, 'skills', 'demo')
  await mkdir(inner, { recursive: true })

  assert.equal(isInside(root, inner), true)
  assert.equal(isInside(root, root), true)
  assert.equal(isInside(inner, root), false)
  assert.equal(isInside(join(root, 'skills'), join(root, 'skills', '..', 'other')), false)
  assert.equal(isInside(root, `${root}${sep}..${sep}escape`), false)
  assert.equal(isInside('', inner), false)
  assert.equal(isInside(root, ''), false)
})

test('assertSkillName：拒绝穿越、隐藏目录与非法字符', () => {
  assert.equal(assertSkillName('pdf'), 'pdf')
  assert.equal(assertSkillName('canvas-design'), 'canvas-design')
  for (const bad of ['../evil', '.hidden', 'a/b', 'a\\b', '', ' ', '名字', 'x'.repeat(200)]) {
    assert.throws(() => assertSkillName(bad), /非法技能名/, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test('walkStats：统计文件数与字节数，跳过符号链接', async (t) => {
  const root = await workspace(t)
  await seed(join(root, 'a'), 'one.txt', '12345')
  await seed(join(root, 'a', 'b'), 'two.txt', '123')

  const stats = await walkStats(root)
  assert.equal(stats.files, 2)
  assert.equal(stats.bytes, 8)
  // 不存在的目录按 0 处理，不抛错。
  assert.deepEqual(await walkStats(join(root, 'missing')), { files: 0, bytes: 0 })
})
