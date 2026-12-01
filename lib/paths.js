/**
 * 数据目录推导。
 *
 * 插件只与 DSH 自己的数据目录打交道，不读当前工作目录、不写临时文件到项目里。
 * 优先级：显式 config.home → 环境变量 DSH_HOME → ~/.dsh（与运行时一致）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 插件私有目录名，放在 DSH_HOME 下。 */
export const HUB_DIR_NAME = 'anthropic-skills'

/**
 * 计算插件用到的全部路径。
 * @param {{ home?: string, skillsRoot?: string, storeRoot?: string }} [config]
 * @returns {{ home: string, hubRoot: string, skillsRoot: string, storeRoot: string, statePath: string }}
 */
export function resolvePaths(config = {}) {
  const home = config.home || process.env.DSH_HOME || join(homedir(), '.dsh')
  const hubRoot = join(home, HUB_DIR_NAME)
  return {
    home,
    hubRoot,
    // DSH 从这里发现用户技能；启用/停用就是让目录在 skillsRoot 与 storeRoot 之间移动。
    skillsRoot: config.skillsRoot || join(home, 'skills'),
    storeRoot: config.storeRoot || join(hubRoot, 'store'),
    statePath: join(hubRoot, 'state.json'),
  }
}

/** 兼容旧名字：index.js 与测试都按这个签名调用。 */
export const defaultPaths = resolvePaths
