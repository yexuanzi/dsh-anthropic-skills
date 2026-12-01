# dsh-anthropic-skills

DeepSeek Harness 插件：从一个 GitHub 来源（默认 [anthropics/skills](https://github.com/anthropics/skills)）安装 Agent Skills，逐个开关、就地预览、手动或定时更新，并在安装前**自动检测与已安装技能的同名冲突**。

An Agent Skills manager for DeepSeek Harness: install, preview, toggle, update, and conflict-check skills from a GitHub source.

## 功能

| 能力 | 说明 |
|---|---|
| 安装 | 下载一次仓库 tarball，只把选中的 `skills/<name>/` 拷进 `<DSH_HOME>/skills/` |
| 逐个开关 | 启用 = 目录在 `skills/`；停用 = 移到 `<DSH_HOME>/anthropic-skills/store/`。DSH 热加载技能目录，**不用重启** |
| 更新 | 比对 GitHub commit sha，只在有变化时重新下载；支持单个更新与「更新已安装」 |
| 自动更新 | 定时（默认 6 小时，±10% 抖动）检查，仅更新已安装的技能；界面可随时开关 |
| 预览 | 点技能名在该行下方直接渲染 `SKILL.md`（标题、列表、代码块、引用） |
| 一键安装推荐 | 顶部「一键安装推荐」把评级为**推荐**且还没装的技能一次装好；已装的跳过，来源里缺目录的记为失败，不会让整批中断 |
| **自动加速** | GitHub 不通时自动探测可用加速地址并按实测速度切换；成功后记住该线路，下次直接用。面板可手动「测速」 |
| 冲突检测 | 按技能名比对已安装技能：插件自带（如 `office-*`）、其他文件系统根（agents 根、项目级）、技能目录里未托管的同名目录 |
| 安全删除 | 卸载需二次确认，且只删本插件安装的技能；未托管的同名目录只能「接管」，不会被误删 |
| 状态以磁盘为准 | 目录被手工挪走时显示「目录缺失」并可一键重装，不会假装仍在启用 |

## 自动加速怎么工作

部分网络环境下 GitHub 会「能连上、下不动」：`codeload.github.com` 握手正常、HEAD 也返回 200，但真正下载时速率极低甚至卡死。所以判定标准不是「连不连得上」，而是**能不能真把字节传下来**：

1. 安装/更新前并发探测直连与内置加速站，每个地址发一次带 `Range` 的 GET，只取前 16 KB；拿不到 4 KB 的一律淘汰（能挡掉「200 + 错误页」这种假可用）。
2. 按实测耗时排序，从最快的开始下载；带 `--speed-limit 4096 --speed-time 20`，卡住的连接会很快让位给下一个候选。
3. 下载成功的地址写进 `state.json`，下次直接排在第一位，不必重新探测，也不会再被慢速直连挡一次。
4. 记住的地址失效时自动作废重探；探测结论 10 分钟过期。
5. `check`（查最新 commit）也是三级回退：官方 API → `commits/<ref>.atom` → atom 走加速站。所以 API 被墙时仍能判断有没有新版本。

加速站只拿到仓库的公开地址；**GitHub 令牌只发给 `api.github.com` 直连，绝不会出现在加速站请求里**。

配置：

```yaml
config:
  mirror: auto        # auto（默认，自动探测）| off（只走直连）| https://你的加速前缀/
  mirrors:            # 可选：覆盖内置列表；字符串或 { id, label, prefix }
    - https://gh-proxy.com/
    - https://ghfast.top/
```

面板顶部的「下载线路」会显示当前线路：`直连`、`gh-proxy.com`（已实际下载成功）、`gh-proxy.com（预选）`（只是测速更快，还没真正下过）。

## 冲突检测怎么判

按**技能名**判断，规则：

1. 名字归一化后比较（忽略大小写，`_` 等价于 `-`），因此 `Canvas_Design` 与 `canvas-design` 会被判为**近似同名**；
2. 冲突来源包括：其他插件注册的技能（通过 Harness 的技能注册表读取）、文件系统里其他位置的同名技能、技能目录里存在但**不是本插件安装**的同名目录；
3. 本插件自己安装的那份不算冲突，不会自我报警。

检测在每次读取状态时自动进行（结果缓存 15 秒），也可以在面板点「检测冲突」，或让 agent 调用 `anthropic_skills` 的 `conflicts` 操作。安装时如果目标名字有冲突，结果里会带 `warnings`，但不阻断安装。

## 安装与使用

在 DSH **设置 → 插件 → 添加插件**里选择本目录或打包后的 `.tgz`，或在支持命令的会话里让 agent 用 `plugin_manager` 的 `install_bundle` 安装。

安装后进入 **设置 → 左侧「Anthropic 技能」**：

- 列表按兼容性分为「推荐 / 注意 / 不建议」，每一项都写明与 DSH 自带能力的关系，以及需要什么运行环境前提；
- 行内开关切换启用状态，即时生效；
- 「检测冲突」「检查更新」「更新已安装」在顶部工具栏；
- 点技能名展开 `SKILL.md` 预览，停用状态也能预览。

Agent 侧工具 `anthropic_skills` 支持：
`list`、`install`、`installRecommended`、`remove`、`enable`、`disable`、`update`、`check`、`preview`、`adopt`、`autoUpdate`、`conflicts`、`probe`。

## 配置

```yaml
- id: anthropic-skills
  name: dsh-anthropic-skills
  config:
    autoUpdate: true        # 首次运行的自动更新默认值
    checkIntervalHours: 6   # 检查间隔（1–168）
    ref: main               # 来源分支、tag 或 commit sha
    home: ""                # 可选：覆盖 DSH_HOME（默认按 DSH_HOME → ~/.dsh 推导）
    mirror: auto            # auto | off | 自定义加速前缀，见下文
```

界面里的自动更新开关会写入 `state.json`，优先于配置里的默认值。

## 数据位置

```
<DSH_HOME>/skills/<name>/                   启用的技能（DSH 从这里读）
<DSH_HOME>/anthropic-skills/store/<name>/   停用的技能
<DSH_HOME>/anthropic-skills/state.json      版本、sha、开关、上次检查时间
```

删掉 `anthropic-skills/` 只会丢失记账与停用副本；把 `store/` 里的目录移回 `skills/` 即可手动恢复。状态文件损坏时会改名成 `state.json.broken-<时间戳>` 留档，插件以空状态继续启动。

## 安全与健壮性设计

- **原子替换**：安装/更新先复制到同盘暂存目录（`skills/.anthropic-skills-staging/`），再把旧目录挪进回收位、新目录改名就位；复制中途失败时旧版本会挪回原位，不会留下半个技能。启动时会清掉上次异常退出遗留的暂存目录。
- **写操作串行**：所有改目录/改状态的动作排在同一条队列里，连续点击不会让同一个目录被搬两次。
- **状态文件可恢复**：先写临时文件再改名；改名被占用时改成「旧文件留 .bak → 新文件就位」，读取端在正式文件缺失或损坏时会回落到 `.bak`。损坏的 JSON 会改名成 `state.json.broken-<时间戳>` 留档。
- **名字白名单**：技能名必须匹配 `^[a-z0-9][a-z0-9._-]*$` 且在目录内，路径穿越（`../x`）和任意名字写入都会被拒绝。
- **不覆盖用户的东西**：技能目录里已存在、但不是本插件安装的同名目录，安装会直接报错，只能选择「接管」后再操作；开关操作同样拒绝接管未托管的目录。
- **开关状态不会被悄悄改掉**：更新和「重新安装」都会保留原来的启用/停用状态。
- **上游错误可读**：GitHub 返回 403/429 时提示「设置 `GITHUB_TOKEN` 环境变量」，并以 429 而不是 500 回给界面；读子进程输出用 `close` 事件，避免 stdio 未读完导致状态码解析失败。
- **冲突数据同源**：一次快照内的徽章、汇总与「检测时间」来自同一次扫描，不会出现「说有 3 个冲突但行上没徽章」。
- **面板异常隔离**：设置页用错误边界包住，渲染异常只显示一块错误提示，不会白屏；动作请求 11 分钟超时（覆盖下载与解包），超时不报成失败而是提示「仍在后台进行」。
- **轮询克制**：页面隐藏时暂停轮询，回到前台立刻补一次。

## 代码结构

```
index.js            装配入口：读配置、建仓库、挂路由/工具/定时器
lib/hub.js          业务核心：安装、一键安装推荐、更新、开关、卸载、接管、检查、预览、冲突
lib/mirror.js       加速地址探测、排序与下载回退（含记忆与 TTL）
lib/state.js        state.json 读写（原子落盘、.bak 恢复、损坏留档、字段校验）
lib/inventory.js    已安装技能清单与同名冲突判定（含并发去重）
lib/fs.js           文件系统原语（原子替换、暂存清理、路径边界、限量读取、移动降级）
lib/http.js         curl / tar 封装，探活、错误映射与 Windows Schannel 兼容
lib/routes.js       两条同源 JSON 路由（方法/类型/体积/跨站校验）
lib/actions.js      动作表与中文摘要，路由与 agent 工具共用
lib/tool.js         anthropic_skills 工具定义
lib/scheduler.js    自动更新调度（链式 setTimeout + 抖动，不重叠）
lib/catalog.js      内置技能目录与兼容性评级
lib/paths.js        数据目录推导
client.js           设置面板（Markdown 渲染、预览、动作反馈、错误边界）
test/               Node 内置 test runner 的单元与集成测试
```

约定：业务逻辑不直接碰 HTTP 与 Cordis 服务，入口只做装配；注释用中文，解释“为什么”而不是重复“做了什么”；不引入任何 npm 运行时依赖（下载走系统 `curl`，解包走系统 `tar`）。

## 开发

```bash
node --check index.js && node --check client.js
node --test          # 47 个用例：安装/一键推荐/开关/更新/预览/冲突/加速探测/损坏恢复/文件系统/路由/工具/调度
```

测试不联网：用本地 `tar.gz` 冒充 GitHub 来源，用注入的 http 层替换下载、探测与 API，每个用例独立的临时 `DSH_HOME`；装配测试用 `scheduler: false` 关掉定时器。

打包后让 DSH 重装：

```bash
npm pack --pack-destination /path/to/plugins .
# 然后在 设置 → 插件 里移除旧包、添加新的 .tgz（客户端 bundle 需要刷新页面）
```

## 已知限制

- GitHub 匿名 API 每小时 60 次（`/repos/{owner}/{repo}/commits/{ref}`），频繁检查可能被限流；设置 `GITHUB_TOKEN` 或 `GH_TOKEN` 环境变量可提高额度。被限流时会自动改用 atom feed，但额度耗尽后仍会提示稍后再试。
- 内置加速站是第三方公共站点，寿命不一；探测会过滤掉失效的，但首次安装仍可能为探测多花十几秒。可用 `mirror` 配置指定自己的线路。
- 加速站会看到你访问的仓库地址（都是公开仓库）；GitHub 令牌不会发往加速站。
- 下载走系统 `curl`，Windows 的 Schannel 后端已自动加 `--ssl-no-revoke`；素材包大小取决于来源仓库，首次安装会下载整仓库 tarball。
- 一次只跑一个写操作（全局串行），下载期间其他行的按钮会禁用，避免状态错乱。
- 冲突判断是**名称级**的，不做功能语义比对。
- 预览上限 400 KB，超出部分截断。

## 更新记录

- **1.3.0**：新增下载线路自动探测与回退（`lib/mirror.js`）：并发探测直连与加速站、按真实速度排序、成功线路持久化并优先复用、失败自动换站；`check` 增加「API → atom → atom 走加速」三级回退，API 被墙时仍能判断更新；新增「一键安装推荐」动作与面板按钮（已装跳过、未托管跳过、缺目录记失败不中断）；面板新增「测速」与下载线路展示。测试增至 47 个，并用真实网络验证了线路切换与一键安装。
- **1.2.0**：重构为分层模块（`lib/` 12 个文件，单一职责）；安装/更新改为原子替换并清理暂存残留；写操作统一串行；状态文件原子写 + `.bak` 兜底 + 损坏留档；上游错误映射成 429/502 而不是 500；冲突检测按多个候选目录查询并合并去重，快照内数据同源；重装保留原开关状态；`autoUpdate` 缺参不再静默关闭；新增 33 个自动化测试；面板修复安装/更新按钮状态、重复点击、请求超时误报，并加入错误边界；补全中文注释。
- **1.1.0**：新增同名冲突检测、未托管目录接管、目录缺失提示。
- **1.0.0**：首个版本：安装、开关、更新、预览。

## 许可

MIT，见 [LICENSE](LICENSE)。技能内容来自各自的来源仓库，遵循其原始许可。
