/**
 * 内置目录：默认来源 anthropics/skills 的已知技能。
 *
 * 插件只管理“目录里有”的技能名，这既是白名单（防止任意名字被写进技能目录），
 * 也是界面的信息源。`rating` 记录与本机能力的兼容性判断，让界面能在安装前
 * 提醒“这个和本地 office-* 重复”或“这个需要 Claude 运行时”。
 *
 * rating 取值：
 * - recommend：与本地能力互补，可直接装；
 * - caution：能装，但有运行时或行为前提；
 * - avoid：与本地技能重复，或面向 Claude 环境，装了反而添乱。
 */
export const SOURCE = Object.freeze({
  owner: 'anthropics',
  repo: 'skills',
  ref: 'main',
  subdir: 'skills',
  label: 'anthropics/skills',
  homepage: 'https://github.com/anthropics/skills',
})

/** recommend = 与本地能力互补；caution = 能装但有前提；avoid = 与本地冲突或环境不符 */
export const CATALOG = [
  {
    name: 'pdf',
    title: 'PDF 工具箱',
    category: '文档',
    rating: 'recommend',
    desc: '读取文本与表格、合并拆分、旋转、加水印、填表单、加解密、图片提取与 OCR。',
    note: '补本地空白：office 只负责 PDF 渲染与格式转换，不做这些操作。触发词与 office 轻微重叠。',
  },
  {
    name: 'canvas-design',
    title: '画布设计',
    category: '视觉',
    rating: 'recommend',
    desc: '用设计原则做海报、静态视觉稿，输出 PNG 与 PDF。',
    note: '本地没有同类技能；与 theme-factory 的配色流程可搭配使用。',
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
    note: '示例配置面向 Claude Desktop，接进 DSH 要用 mcp-manager 的配置；本机已有连接侧能力。',
  },
  {
    name: 'skill-creator',
    title: '技能编写与评测',
    category: '工程',
    rating: 'caution',
    desc: '从零创建技能、优化描述触发、跑评测对比。',
    note: '描述优化与评测依赖 claude CLI，DSH 里跑不通；造 DSH 技能应以 dsh-doc 的规范为准。',
  },
  {
    name: 'webapp-testing',
    title: 'Web 应用测试',
    category: '工程',
    rating: 'caution',
    desc: '用 Playwright 写脚本验证本地前端、抓截图与浏览器日志。',
    note: '需要 Python Playwright + 浏览器内核；本机 python 不在 PATH，需先补环境。',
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
    note: '与本地 office-docx 直接重复；自带脚本用裸 python 与 soffice.py，本机不可用。',
  },
  {
    name: 'pptx',
    title: 'PowerPoint',
    category: '文档',
    rating: 'avoid',
    desc: '创建、编辑、解析 .pptx/.potx。',
    note: '与本地 office-pptx 直接重复，两套流程会互相抢触发。',
  },
  {
    name: 'xlsx',
    title: 'Excel 表格',
    category: '文档',
    rating: 'avoid',
    desc: '读写清洗表格、公式、格式与图表。',
    note: '与本地 office-xlsx 重复；scripts/recalc.py 和 office_recalculate 是同一件事。',
  },
  {
    name: 'claude-api',
    title: 'Claude API 参考',
    category: '参考',
    rating: 'avoid',
    desc: 'Claude / Anthropic SDK 的模型 id、价格、参数、流式与工具调用。',
    note: '本机跑的是 DeepSeek 模型；它的触发条件极宽，会在无关问题里给错事实。',
  },
  {
    name: 'academy-guide',
    title: 'Claude Academy 导览',
    category: '参考',
    rating: 'avoid',
    desc: '回答如何使用 Claude 产品或功能时，推荐对应课程与教程。',
    note: '面向 Claude 产品；DSH 里没有对应语境。',
  },
  {
    name: 'internal-comms',
    title: '内部沟通文书',
    category: '写作',
    rating: 'avoid',
    desc: '按 Anthropic 内部格式写状态报告、3P 更新、公司通讯。',
    note: '公司专用格式，本机无使用场景。',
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
    note: '需要 Slack 场景；本机没有。',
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
