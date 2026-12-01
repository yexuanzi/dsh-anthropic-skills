# dsh-anthropic-skills

DeepSeek Harness 插件：从一个 GitHub 来源（默认 [anthropics/skills](https://github.com/anthropics/skills)）安装 Agent Skills，逐个开关、就地预览、手动或定时更新，并在安装前**自动检测与本地已有技能的同名冲突**。

An Agent Skills manager for DeepSeek Harness: install, preview, toggle, update, and conflict-check skills from a GitHub source.

## 功能

| 能力 | 说明 |
|---|---|
| 安装 | 下载一次仓库 tarball，只把选中的 `skills/<name>/` 拷进 `<DSH_HOME>/skills/` |
| 逐个开关 | 启用 = 目录在 `skills/`；停用 = 移到 `<DSH_HOME>/anthropic-skills/store/`。DSH 热加载技能目录，**不用重启** |
| 更新 | 比对 GitHub commit sha，只在有变化时重新下载；支持单个更新与「更新已安装」 |
| 自动更新 | 定时（默认 6 小时）检查，仅更新已安装的技能；界面可随时开关 |
| 预览 | 点技能名在该行下方直接渲染 `SKILL.md` |
| **冲突检测** | **自动**比对本地技能名：插件自带技能（如 `office-*`）、其他文件系统根（agents 根、项目级）、以及技能目录里未托管的同名目录 |
| 安全删除 | 卸载需二次确认，且只删本插件安装的技能；未托管的同名目录只能「接管」，不会被误删 |
| 状态以磁盘为准 | 目录被手工挪走时显示「目录缺失」并可一键重装，不会假装仍在启用 |

## 冲突检测怎么判

按**技能名**判断，规则：

1. 名字归一化后比较（忽略大小写，`_` 等价于 `-`），因此 `Canvas_Design` 与 `canvas-design` 会被判为**近似同名**；
2. 冲突来源包括：
   - 其他插件注册的技能（例如 `office`、`office-docx` 等，通过 Harness 的技能注册表读取）；
   - 文件系统里其他位置的同名技能（agents 根、项目级技能目录）；
   - 技能目录里存在但**不是本插件安装**的同名目录；
3. 本插件自己安装的那份不算冲突，不会自我报警。

检测在每次读取状态时自动进行（结果缓存 15 秒），也可以在面板点「检测冲突」，或让 agent 调用 `anthropic_skills` 的 `conflicts` 操作。安装时如果目标名字有冲突，结果里会带 `warnings`，但不阻断安装。

## 安装

```bash
dsh plugin --profile desktop add github:yexuanzi/dsh-anthropic-skills
```

或在 DSH **设置 → 插件 → 添加插件**里选择本地目录 / 包。

安装后在 **设置 → 左侧「Anthropic 技能」** 使用。

## 使用

- 列表按兼容性分为「推荐 / 注意 / 不建议」，每一项都写明与本地能力的关系；
- 行内开关切换启用状态，即时生效；
- 「检测冲突」「检查更新」「更新已安装」在顶部工具栏；
- 点技能名展开 `SKILL.md` 预览。

Agent 侧工具 `anthropic_skills` 支持：
`list`、`install`、`remove`、`enable`、`disable`、`update`、`check`、`preview`、`adopt`、`autoUpdate`、`conflicts`。

## 配置

```yaml
- id: anthropic-skills
  name: dsh-anthropic-skills
  config:
    autoUpdate: true        # 是否自动更新
    checkIntervalHours: 6   # 检查间隔（1–168）
```

## 数据位置

```
<DSH_HOME>/skills/<name>/                启用的技能（DSH 从这里读）
<DSH_HOME>/anthropic-skills/store/<name>/ 停用的技能
<DSH_HOME>/anthropic-skills/state.json   版本、sha、开关、上次检查时间
```

删掉 `anthropic-skills/` 只会丢失记账与停用副本；把 `store/` 里的目录移回 `skills/` 即可手动恢复。

## 已知限制

- GitHub 匿名 API 每小时 60 次（`/repos/{owner}/{repo}/commits/{ref}`），频繁检查可能被限流；
- 下载走系统 `curl`，Windows 的 Schannel 后端已自动加 `--ssl-no-revoke`；
- 一次只跑一个写操作（全局串行），下载期间其他行的开关不受影响；
- 冲突判断是**名称级**的，不做功能语义比对。

## 许可

MIT，见 [LICENSE](LICENSE)。技能内容来自各自的来源仓库，遵循其原始许可。
