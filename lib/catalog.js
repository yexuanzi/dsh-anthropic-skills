/**
 * 内置目录：默认来源 anthropics/skills 的已知技能。
 *
 * 插件只管理“目录里有”的技能名，这既是白名单（防止任意名字被写进技能目录），
 * 也是界面的信息源。
 *
 * `rating` 只表达两件与具体机器无关的事：这个技能与 DSH 自带能力是否重叠、
 * 以及它需要什么运行环境。不写“某台机器上有没有装 Python”这类断言——
 * 每个人的环境不同，装之前由用户自己判断前提是否满足。
 *
 * rating 取值：
 * - recommend：与 DSH 自带能力互补，通常可以直接装；
 * - caution：能装，但有运行时或行为上的前提；
 * - avoid：与自带能力重复，或依赖 DSH 不具备的运行环境，装了多半是添乱。
 */
export const SOURCE = Object.freeze({
  owner: 'anthropics',
  repo: 'skills',
  ref: 'main',
  subdir: 'skills',
  label: 'anthropics/skills',
  homepage: 'https://github.com/anthropics/skills',
})

/** recommend = 与自带能力互补；caution = 能装但有前提；avoid = 与自带能力重复或环境不符 */
export const CATALOG = [
  {
    name: 'pdf',
    title: 'PDF 工具箱',
    category: '文档',
    rating: 'recommend',
    desc: '读取文本与表格、合并拆分、旋转、加水印、填表单、加解密、图片提取与 OCR。',
    note: 'office 系列只做 PDF 渲染与格式转换，不做这些操作；触发词与 office 轻微重叠。',
  },
  {
    name: 'canvas-design',
    title: '画布设计',
    category: '视觉',
    rating: 'recommend',
    desc: '用设计原则做海报、静态视觉稿，输出 PNG 与 PDF。',
    note: '与 theme-factory 的配色流程可搭配使用。',
  },
  {
    name: 'frontend-design',
    title: '前端视觉设计',
    category: '视觉',
    rating: 'recommend',
    desc: '有辨识度的视觉方向、排版层级与界面完成度，避免模板感。',
    note: '写前端页面时补充设计判断；不替代 dsh-doc 的 DSH UI 插件规范。',
  },
  {
    name: 'web-artifacts-builder',
    title: '多组件 Web 成品',
    category: '视觉',
    rating: 'recommend',
    desc: '用 React + Tailwind 搭多组件、带状态和路由的交互式成品。',
    note: '适合复杂单页应用；简单单文件 HTML 不需要它。',
  },
  {
    name: 'theme-factory',
    title: '主题工厂',
    category: '视觉',
    rating: 'recommend',
    desc: '10 套预设主题（配色 + 字体），也能按需生成新主题，套到文档、幻灯片、网页上。',
    note: '自带 themes/ 与展示 PDF，纯资源型技能。',
  },
  {
    name: 'algorithmic-art',
    title: '算法艺术',
    category: '视觉',
    rating: 'recommend',
    desc: '用 p5.js 做生成艺术：种子随机、流场、粒子系统、可调参数。',
    note: '自带 templates/（生成器模板 + 查看器）。',
  },
  {
    name: 'doc-coauthoring',
    title: '文档协作写作',
    category: '写作',
    rating: 'recommend',
    desc: '结构化共创文档：需求、技术方案、决策记录，迭代到读者能懂。',
    note: '与文档格式技能不冲突，负责流程而不是排版。',
  },
  {
    name: 'mcp-builder',
    title: 'MCP 服务器开发',
    category: '工程',
    rating: 'recommend',
    desc: '设计并实现高质量 MCP server（Python FastMCP / Node SDK）。',
    note: '示例配置面向 Claude Desktop；接进 DSH 要用 MCP 管理器的配置，不要直接套用示例。',
  },
  {
    name: 'skill-creator',
    title: '技能编写与评测',
    category: '工程',
    rating: 'caution',
    desc: '从零创建技能、优化描述触发、跑评测对比。',
    note: '描述优化与评测依赖 claude CLI，没有该 CLI 时这两步不可用；编写 DSH 技能应以 dsh-doc 的规范为准。',
  },
  {
    name: 'webapp-testing',
    title: 'Web 应用测试',
    category: '工程',
    rating: 'caution',
    desc: '用 Playwright 写脚本验证前端、抓截图与浏览器日志。',
    note: '需要 Python Playwright 与浏览器内核，缺失时无法运行。',
  },
  {
    name: 'discernment-nudge',
    title: '追问提示',
    category: '行为',
    rating: 'caution',
    desc: '在实质性回答后追加 2-3 个针对性追问，帮用户核对事实与假设。',
    note: '会改变每条回复的收尾格式，且每会话只能触发一次。',
  },
  {
    name: 'docx',
    title: 'Word 文档',
    category: '文档',
    rating: 'avoid',
    desc: '创建、读取、编辑 .docx/.dotx。',
    note: '与 office-docx 功能重复；自带脚本依赖 python 与 soffice，需要额外准备环境。',
  },
  {
    name: 'pptx',
    title: 'PowerPoint',
    category: '文档',
    rating: 'avoid',
    desc: '创建、编辑、解析 .pptx/.potx。',
    note: '与 office-pptx 功能重复，两套流程会互相抢触发。',
  },
  {
    name: 'xlsx',
    title: 'Excel 表格',
    category: '文档',
    rating: 'avoid',
    desc: '读写清洗表格、公式、格式与图表。',
    note: '与 office-xlsx 功能重复；scripts/recalc.py 和 office_recalculate 是同一件事。',
  },
  {
    name: 'claude-api',
    title: 'Claude API 参考',
    category: '参考',
    rating: 'avoid',
    desc: 'Claude / Anthropic SDK 的模型 id、价格、参数、流式与工具调用。',
    note: '面向 Claude / Anthropic 模型；用其他模型时触发条件过宽，容易在无关问题里给出错误事实。',
  },
  {
    name: 'academy-guide',
    title: 'Claude Academy 导览',
    category: '参考',
    rating: 'avoid',
    desc: '回答如何使用 Claude 产品或功能时，推荐对应课程与教程。',
    note: '面向 Claude 产品，DSH 场景下用不上。',
  },
  {
    name: 'internal-comms',
    title: '内部沟通文书',
    category: '写作',
    rating: 'avoid',
    desc: '按 Anthropic 内部格式写状态报告、3P 更新、公司通讯。',
    note: 'Anthropic 内部专用格式，绝大多数场景用不上。',
  },
  {
    name: 'brand-guidelines',
    title: 'Anthropic 品牌规范',
    category: '视觉',
    rating: 'avoid',
    desc: '把 Anthropic 官方配色与字体套到产出物上。',
    note: '会用 Anthropic 的品牌覆盖你自己的视觉规范。',
  },
  {
    name: 'slack-gif-creator',
    title: 'Slack 动图',
    category: '视觉',
    rating: 'avoid',
    desc: '制作适合 Slack 的动图 GIF，含尺寸校验与动画思路。',
    note: '依赖 Slack 使用场景。',
  },
]

const INDEX = new Map(CATALOG.map((entry) => [entry.name, entry]))

/** 目录条目，未收录的名字返回 undefined。 */
export function catalogEntry(skillName) {
  return INDEX.get(skillName)
}

/** 该名字是否在目录里（大小写敏感：目录里的名字都是小写）。 */
export function isCatalogSkill(skillName) {
  return typeof skillName === 'string' && INDEX.has(skillName)
}

/** 目录里的全部技能名，按目录顺序。 */
export const CATALOG_NAMES = CATALOG.map((entry) => entry.name)
