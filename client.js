window.__ModuleLoader__.load({
  id: 'dsh-anthropic-skills',
  /**
   * 设置页面板。
   *
   * 浏览器侧只有这一个文件：DSH 的 Client 模块表只注入 React，没有打包器可用的
   * 相对导入，所以用“常量 → 样式 → 基础组件 → Markdown → 行/面板 → 注册”的分区
   * 把结构讲清楚，而不是把逻辑塞进一个巨型组件。
   *
   * 数据全部来自 Host 的两条同源 JSON 路由；面板不自己推断磁盘状态。
   */
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    // ===== 常量 =====

    const ENDPOINT_STATE = '/anthropic-skills/state'
    const ENDPOINT_ACTION = '/anthropic-skills/action'

    /** 轮询间隔：与 Host 侧冲突缓存（15 秒）同一量级即可。 */
    const POLL_MS = 20_000

    /** 只读请求（状态、预览）的超时；这类请求应当很快返回。 */
    const READ_TIMEOUT_MS = 30_000

    /**
     * 动作请求的超时。安装/更新要下载并解包整仓库，Host 侧给下载与解包各 300 秒，
     * 所以这里的上限必须留够；超时只影响界面等待，Host 侧动作仍会跑完，
     * 因此超时提示要写成“仍在后台进行”，不能报成失败。
     */
    const ACTION_TIMEOUT_MS = 660_000

    /**
     * 主题 token。写死回退色只为“token 被改名时仍能看”，正常情况全部走主题。
     * 前缀 dsw-alias-* 是 DSH 0.2.x 的真实 token。
     */
    const T = {
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      muted: 'var(--dsw-alias-label-secondary, #61666d)',
      faint: 'var(--dsw-alias-label-tertiary, #8a9099)',
      border: 'var(--dsw-alias-border-l2, rgba(128,132,144,0.26))',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(128,132,144,0.06))',
      active: 'var(--dsw-alias-interactive-bg-active, rgba(38,49,72,0.1))',
      accent: 'var(--dsw-alias-link, #2f6feb)',
      danger: 'var(--dsw-alias-state-error-primary, #d94848)',
      ok: 'var(--dsw-alias-state-success-primary, #1a9c62)',
      warn: 'var(--dsw-alias-state-warn-label, #a06a00)',
      thumb: 'var(--dsw-alias-switch-thumb, #ffffff)',
      codeBlock: 'var(--dsw-alias-markdown-code-block, rgba(128,132,144,0.1))',
      inlineCode: 'var(--dsw-alias-markdown-inline-code, rgba(128,132,144,0.12))',
    }

    /** 兼容性分组；顺序就是界面顺序。描述只讲与自带能力的关系和前提，不预设用户环境。 */
    const GROUPS = [
      { rating: 'recommend', title: '推荐', hint: '与 DSH 自带能力互补，通常可以直接装' },
      { rating: 'caution', title: '注意', hint: '能装，但需要额外的运行时或会改变行为' },
      { rating: 'avoid', title: '不建议', hint: '与自带能力重复，或依赖 DSH 不具备的运行环境' },
    ]

    /**
     * 界面文案集中在这里。DSH 的 locale JSON 只用于插件列表的标题/描述/详情，
     * 面板文案不经过它；将来要做多语言时，替换这一个对象即可。
     */
    const TEXT = {
      title: 'Anthropic 技能',
      skillDirectory: '技能目录',
      autoUpdate: '自动更新',
      lastChecked: '上次检查',
      check: '检查更新',
      checking: '检查中…',
      conflicts: '检测冲突',
      detecting: '检测中…',
      updateAll: '更新已安装',
      installRecommended: '一键安装推荐',
      installRecommendedBusy: '安装推荐中…',
      probe: '测速',
      probing: '测速中…',
      mirrorDirect: '直连',
      mirrorUnknown: '未探测',
      mirrorOff: '加速关闭',
      mirrorProbing: '探测中…',
      refresh: '刷新',
      loading: '加载技能状态…',
      loadFailed: '读取技能状态失败',
      retry: '重试',
      install: '安装',
      installing: '安装中…',
      reinstall: '重新安装',
      update: '更新',
      updating: '更新中…',
      adopt: '接管',
      remove: '卸载',
      confirmRemove: '删除后需要重新下载，确认？',
      confirm: '确认删除',
      cancel: '取消',
      collapse: '收起',
      previewing: '读取中…',
      noSkills: '没有可管理的技能',
    }

    /** 动作 → 中文名，用于“处理中：…”提示。 */
    const ACTION_LABELS = {
      install: '安装',
      installRecommended: '安装推荐技能',
      update: '更新',
      enable: '启用',
      disable: '停用',
      remove: '卸载',
      adopt: '接管',
      check: '检查更新',
      conflicts: '检测冲突',
      probe: '下载地址测速',
      autoUpdate: '切换自动更新',
    }

    /** 需要长时间下载的动作；其余动作仍按读请求的节奏。 */
    const SLOW_ACTIONS = new Set(['install', 'update', 'installRecommended', 'check', 'conflicts', 'probe'])

    /** 加速地址状态的一句话描述。 */
    const describeMirror = (mirror) => {
      if (!mirror) return TEXT.mirrorUnknown
      if (mirror.mode === 'off') return TEXT.mirrorOff
      if (mirror.probing) return TEXT.mirrorProbing
      if (mirror.id === '' && (mirror.label === '' || mirror.label === undefined)) return TEXT.mirrorUnknown
      const name = mirror.id === 'direct' ? TEXT.mirrorDirect : (mirror.label || mirror.id)
      // 只探测过、还没真正下载成功：标注出来，别让人以为已经验证过。
      return mirror.verified === false ? `${name}（预选）` : name
    }

    const toneColor = (tone) => (tone === 'ok'
      ? T.ok
      : tone === 'danger'
        ? T.danger
        : tone === 'warn'
          ? T.warn
          : T.muted)

    const ratingTone = (rating) => (rating === 'recommend' ? 'ok' : rating === 'avoid' ? 'danger' : 'warn')

    // ===== 样式 =====

    const S = {
      root: { color: T.text, padding: '4px 2px 24px', fontSize: 13, lineHeight: 1.55 },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 10 },
      title: { margin: 0, fontSize: 15, fontWeight: 600 },
      sub: { margin: '2px 0 0', color: T.muted, fontSize: 12 },
      faint: { margin: '2px 0 0', color: T.faint, fontSize: 11.5 },
      toolbar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      list: { border: `1px solid ${T.border}`, borderRadius: 10, overflow: 'hidden' },
      groupHeader: { display: 'flex', alignItems: 'baseline', gap: 8, padding: '8px 12px', background: T.surface, borderTop: `1px solid ${T.border}` },
      groupTitle: { fontSize: 12, fontWeight: 600 },
      groupHint: { fontSize: 11.5, color: T.faint },
      row: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 12px', borderTop: `1px solid ${T.border}` },
      rowActive: { background: T.active, boxShadow: `inset 2px 0 0 ${T.accent}` },
      rowMain: { minWidth: 0, flex: 1 },
      badges: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
      nameBtn: { fontWeight: 600, fontSize: 13, cursor: 'pointer', border: 0, background: 'transparent', color: T.text, padding: 0, textAlign: 'left' },
      nameStatic: { fontWeight: 600, fontSize: 13, color: T.muted },
      desc: { color: T.muted, fontSize: 12, margin: '3px 0 0' },
      note: { color: T.faint, fontSize: 11.5, margin: '3px 0 0' },
      actions: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', marginLeft: 'auto' },
      badge: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: '1px solid currentColor', whiteSpace: 'nowrap' },
      notice: { margin: '0 0 10px', padding: '8px 10px', borderRadius: 8, fontSize: 12, background: T.surface, border: `1px solid ${T.border}` },
      details: { margin: '6px 0 0', paddingLeft: 18 },
      confirm: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: T.danger },
      preview: { padding: '10px 14px 14px', background: T.surface, borderTop: `1px solid ${T.border}` },
      previewHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 },
      pre: { background: T.codeBlock, padding: '8px 10px', borderRadius: 8, overflow: 'auto', fontSize: 11.5, lineHeight: 1.5, margin: '0 0 8px' },
      code: { background: T.inlineCode, padding: '1px 4px', borderRadius: 4, fontSize: 11.5 },
      empty: { padding: 16, color: T.muted, fontSize: 12 },
      statusRow: { display: 'flex', alignItems: 'center', gap: 6, color: T.muted, fontSize: 12 },
      previewMeta: { color: T.faint, fontSize: 11 },
      previewActions: { display: 'flex', gap: 8, alignItems: 'center' },
    }

    // ===== 基础组件 =====

    function Badge({ text, tone }) {
      return h('span', { style: { ...S.badge, color: toneColor(tone) } }, text)
    }

    function Button({ children, onClick, tone = 'plain', busy = false, disabled = false, title, style }) {
      const inert = Boolean(disabled) || Boolean(busy)
      const accent = tone === 'danger' ? T.danger : tone === 'primary' ? T.accent : T.border
      const color = tone === 'danger' ? T.danger : tone === 'primary' ? T.accent : T.text
      return h('button', {
        type: 'button',
        title,
        disabled: inert,
        'aria-disabled': inert ? 'true' : 'false',
        'aria-busy': busy ? 'true' : 'false',
        onClick: inert ? undefined : onClick,
        style: {
          fontSize: 12,
          padding: '4px 12px',
          minHeight: 26,
          borderRadius: 6,
          border: `1px solid ${accent}`,
          background: 'transparent',
          color,
          opacity: inert ? 0.45 : 1,
          cursor: inert ? 'default' : 'pointer',
          ...style,
        },
      }, children)
    }

    function Switch({ checked, onChange, label, disabled }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        title: label,
        disabled: Boolean(disabled),
        'aria-disabled': disabled ? 'true' : 'false',
        onClick: disabled ? undefined : () => onChange(!checked),
        style: {
          width: 36,
          height: 20,
          borderRadius: 999,
          padding: 0,
          position: 'relative',
          flex: 'none',
          border: `1px solid ${checked ? T.accent : T.border}`,
          background: checked ? T.accent : 'transparent',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.45 : 1,
          transition: 'background 120ms ease',
        },
      }, h('span', {
        style: {
          position: 'absolute',
          top: 2,
          left: checked ? 18 : 2,
          width: 14,
          height: 14,
          borderRadius: '50%',
          background: T.thumb,
          transition: 'left 120ms ease',
        },
      }))
    }

    /** 渲染异常兜底：宁可显示一块错误提示，也不要整个设置页白屏。 */
    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[anthropic-skills] 面板渲染失败：', error, info)
        }
      }

      render() {
        if (this.state.error !== null) {
          return h('div', { style: S.root, role: 'alert' },
            h('p', { style: { ...S.notice, color: T.danger } }, `面板出错了：${String(this.state.error?.message ?? this.state.error)}`),
            h(Button, { onClick: () => this.setState({ error: null }) }, TEXT.retry),
          )
        }
        return this.props.children
      }
    }

    // ===== Markdown =====

    /**
     * 行内标记：`代码`、**加粗**、[链接](https://…)。
     * 链接只放行 http(s)，其余协议降级成普通文本，避免 javascript: 之类被执行。
     */
    function renderInline(text, keyPrefix) {
      const nodes = []
      const source = String(text)
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
      let last = 0
      let index = 0
      let match
      while ((match = pattern.exec(source)) !== null) {
        if (match.index > last) nodes.push(source.slice(last, match.index))
        const token = match[0]
        if (token.startsWith('`')) {
          nodes.push(h('code', { key: `${keyPrefix}c${index++}`, style: S.code }, token.slice(1, -1)))
        } else if (token.startsWith('**')) {
          nodes.push(h('strong', { key: `${keyPrefix}b${index++}` }, token.slice(2, -2)))
        } else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          const safe = link !== null && /^https?:\/\//i.test(link[2]) ? link[2] : undefined
          nodes.push(h('a', {
            key: `${keyPrefix}a${index++}`,
            href: safe,
            target: '_blank',
            rel: 'noreferrer',
            style: { color: safe === undefined ? T.muted : T.accent },
          }, link === null ? token : link[1]))
        }
        last = match.index + token.length
      }
      if (last < source.length) nodes.push(source.slice(last))
      return nodes
    }

    /**
     * 极简 Markdown 渲染：标题、列表、代码围栏、引用、分隔线、段落。
     * 目标是把 SKILL.md 读顺眼，不追求完整语法；未闭合的代码围栏也能正常收尾。
     */
    function renderMarkdown(text) {
      const lines = String(text ?? '').split(/\r?\n/)
      const blocks = []
      let i = 0
      let key = 0

      while (i < lines.length) {
        const line = lines[i]

        if (/^\s*```/.test(line)) {
          const body = []
          i += 1
          while (i < lines.length && !/^\s*```/.test(lines[i])) {
            body.push(lines[i])
            i += 1
          }
          i += 1
          blocks.push(h('pre', { key: `fence-${key++}`, style: S.pre }, h('code', null, body.join('\n'))))
          continue
        }

        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          // 面板本身处于设置页的 h3 之下，所以整体下移两级，保持文档层级。
          blocks.push(h(`h${Math.min(6, level + 2)}`, {
            key: `h-${key++}`,
            style: { margin: level === 1 ? '4px 0 8px' : '12px 0 6px', fontSize: level <= 2 ? 15 : 13.5 },
          }, renderInline(heading[2], `h${key}-`)))
          i += 1
          continue
        }

        if (/^\s*([-*+])\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*([-*+])\s+/.test(lines[i])) {
            items.push(h('li', { key: `ul-${key}-${i}` },
              renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''), `ul${i}-`)))
            i += 1
          }
          blocks.push(h('ul', { key: `ul-${key++}`, style: { margin: '0 0 8px', paddingLeft: 20 } }, items))
          continue
        }

        if (/^\s*\d+\.\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
            items.push(h('li', { key: `ol-${key}-${i}` },
              renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''), `ol${i}-`)))
            i += 1
          }
          blocks.push(h('ol', { key: `ol-${key++}`, style: { margin: '0 0 8px', paddingLeft: 20 } }, items))
          continue
        }

        if (/^>\s?/.test(line)) {
          const quoted = []
          while (i < lines.length && /^>\s?/.test(lines[i])) {
            quoted.push(lines[i].replace(/^>\s?/, ''))
            i += 1
          }
          blocks.push(h('blockquote', {
            key: `q-${key++}`,
            style: { margin: '0 0 8px', paddingLeft: 10, borderLeft: `3px solid ${T.border}`, color: T.muted },
          }, renderInline(quoted.join(' '), `q${key}-`)))
          continue
        }

        if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
          blocks.push(h('hr', { key: `hr-${key++}`, style: { border: 0, borderTop: `1px solid ${T.border}`, margin: '10px 0' } }))
          i += 1
          continue
        }

        if (line.trim() === '') {
          i += 1
          continue
        }

        // 普通段落：一直吃到空行或下一个块级标记。
        const paragraph = [line]
        i += 1
        while (
          i < lines.length
          && lines[i].trim() !== ''
          && !/^(#{1,6}\s|>\s?|\s*[-*+]\s+|\s*\d+\.\s|\s*```)/.test(lines[i])
        ) {
          paragraph.push(lines[i])
          i += 1
        }
        blocks.push(h('p', { key: `p-${key++}`, style: { margin: '0 0 8px' } },
          renderInline(paragraph.join(' '), `p${key}-`)))
      }

      return blocks
    }

    // ===== 预览 =====

    /** 简化版请求：统一超时、统一从 { ok, error, result } 里取载荷。 */
    async function requestJson(endpoint, options = {}, timeoutMs = READ_TIMEOUT_MS) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(endpoint, { ...options, signal: controller.signal })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok || payload.ok === false) {
          throw new Error(payload.error || `HTTP ${response.status}`)
        }
        return payload
      } catch (error) {
        // 超时不代表失败：Host 侧的动作还在跑，下一次轮询会带回真实结果。
        if (error?.name === 'AbortError') {
          throw new Error('等待超时，动作可能仍在后台进行，稍后「刷新」查看结果')
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
    }

    /** 预览随 rev 变化重新读取，保证安装/开关/更新后不会看到旧内容。 */
    function Preview({ name, rev, onClose }) {
      const [state, setState] = useState({ loading: true, text: '', error: '', where: '', truncated: false, bytes: 0 })

      useEffect(() => {
        let alive = true
        setState({ loading: true, text: '', error: '', where: '', truncated: false, bytes: 0 })
        requestJson(ENDPOINT_ACTION, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'preview', name }),
        })
          .then((payload) => {
            if (!alive) return
            const result = payload.result ?? {}
            setState({
              loading: false,
              text: String(result.text ?? ''),
              error: '',
              where: String(result.where ?? ''),
              truncated: Boolean(result.truncated),
              bytes: Number(result.bytes ?? 0),
            })
          })
          .catch((error) => {
            if (alive) setState({ loading: false, text: '', error: error.message, where: '', truncated: false, bytes: 0 })
          })
        return () => { alive = false }
      }, [name, rev])

      return h('div', { style: S.preview },
        h('div', { style: S.previewHead },
          h('strong', { style: { fontSize: 12.5 } }, `SKILL.md · ${name}`),
          h('div', { style: S.previewActions },
            state.where ? h('span', { style: S.previewMeta }, state.where === 'store' ? '已停用目录' : '技能目录') : null,
            state.bytes > 0 ? h('span', { style: S.previewMeta }, `${state.bytes} 字节`) : null,
            h(Button, { onClick: onClose }, TEXT.collapse),
          ),
        ),
        state.loading ? h('div', { style: { color: T.muted } }, TEXT.previewing) : null,
        state.error ? h('div', { role: 'alert', style: { color: T.danger } }, state.error) : null,
        state.text ? h('div', null, renderMarkdown(state.text)) : null,
        state.truncated ? h('p', { style: { ...S.note, color: T.warn } }, '内容超过 400 KB，已截断。') : null,
      )
    }

    // ===== 行 =====

    /** 一行技能：状态徽章、说明、冲突提示与操作按钮。 */
    function SkillRow({ skill, busy, confirming, active, onAction, onConfirm, onCancelConfirm, onPreview }) {
      const rowBusy = busy !== null && busy.name === skill.name
      const anyBusy = busy !== null
      // 该行自身正在执行的动作，用于把按钮文案换成“安装中…”。
      const rowAction = rowBusy ? busy.action : ''
      const canPreview = skill.installed || skill.unmanaged
      const badges = []

      if (skill.unmanaged) badges.push({ text: '未托管', tone: 'warn' })
      else if (skill.missing) badges.push({ text: '目录缺失', tone: 'danger' })
      else if (!skill.installed) badges.push({ text: '未安装', tone: '' })
      else if (skill.enabled) badges.push({ text: '已启用', tone: 'ok' })
      else badges.push({ text: '已停用', tone: 'warn' })

      if (skill.updateAvailable) badges.push({ text: '有更新', tone: 'warn' })
      else if (skill.installed && skill.sha) badges.push({ text: '已是最新', tone: '' })
      else if (skill.installed) badges.push({ text: '未检查', tone: '' })

      if (skill.conflict) badges.push({ text: skill.conflict.exact ? '同名冲突' : '近似同名', tone: 'danger' })

      const actions = []
      if (confirming === skill.name) {
        actions.push(h('span', { key: 'confirm', style: S.confirm },
          TEXT.confirmRemove,
          h(Button, { tone: 'danger', disabled: anyBusy, onClick: () => onAction('remove', { name: skill.name }, skill.name) }, TEXT.confirm),
          h(Button, { disabled: anyBusy, onClick: onCancelConfirm }, TEXT.cancel),
        ))
      } else {
        if (skill.managed) {
          actions.push(h(Switch, {
            key: 'switch',
            checked: skill.enabled,
            label: `${skill.enabled ? '停用' : '启用'} ${skill.name}`,
            // 目录缺失时没有可搬的东西，开关没有意义。
            disabled: anyBusy || skill.missing,
            onChange: (next) => onAction(next ? 'enable' : 'disable', { name: skill.name }, skill.name),
          }))
        }
        if (!skill.installed && !skill.missing) {
          actions.push(h(Button, {
            key: 'install',
            tone: 'primary',
            busy: rowAction === 'install',
            disabled: anyBusy && !rowBusy,
            onClick: () => onAction('install', { names: [skill.name] }, skill.name),
          }, rowAction === 'install' ? TEXT.installing : TEXT.install))
        }
        if (skill.missing) {
          actions.push(h(Button, {
            key: 'reinstall',
            tone: 'primary',
            busy: rowAction === 'install',
            disabled: anyBusy && !rowBusy,
            onClick: () => onAction('install', { names: [skill.name] }, skill.name),
          }, rowAction === 'install' ? TEXT.installing : TEXT.reinstall))
        }
        if (skill.unmanaged) {
          actions.push(h(Button, {
            key: 'adopt',
            disabled: anyBusy && !rowBusy,
            onClick: () => onAction('adopt', { name: skill.name }, skill.name),
          }, TEXT.adopt))
        }
        if (skill.installed && !skill.unmanaged && skill.updateAvailable) {
          actions.push(h(Button, {
            key: 'update',
            tone: 'primary',
            busy: rowAction === 'update',
            disabled: anyBusy && !rowBusy,
            onClick: () => onAction('update', { names: [skill.name] }, skill.name),
          }, rowAction === 'update' ? TEXT.updating : TEXT.update))
        }
        if (skill.installed && !skill.unmanaged) {
          actions.push(h(Button, {
            key: 'remove',
            tone: 'danger',
            disabled: anyBusy,
            onClick: () => onConfirm(skill.name),
          }, TEXT.remove))
        }
      }

      return h('div', { style: { ...S.row, ...(active ? S.rowActive : null) } },
        h('div', { style: S.rowMain },
          h('div', { style: S.badges },
            canPreview
              ? h('button', {
                type: 'button',
                style: S.nameBtn,
                'aria-expanded': active ? 'true' : 'false',
                onClick: () => onPreview(skill.name),
              }, skill.name)
              : h('span', { style: S.nameStatic, title: '安装后可预览' }, skill.name),
            badges.map((badge) => h(Badge, { key: badge.text, text: badge.text, tone: badge.tone })),
          ),
          h('p', { style: S.desc }, skill.desc),
          skill.note ? h('p', { style: S.note }, skill.note) : null,
          skill.conflict
            ? h('p', { style: { ...S.note, color: T.danger } }, `冲突：${skill.conflict.summary}`)
            : null,
        ),
        h('div', { style: S.actions }, actions),
      )
    }

    // ===== 面板 =====

    /** 把动作结果翻译成一条界面提示；细节列表只给失败项与冲突。 */
    function noticeFor(action, result) {
      switch (action) {
        case 'install':
        case 'update':
        case 'installRecommended': {
          const done = result?.installed ?? []
          const failed = result?.failed ?? []
          const warnings = result?.warnings ?? []
          const skipped = result?.skipped ?? []
          const verb = action === 'install' ? '安装' : action === 'update' ? '更新' : '一键安装推荐'
          const details = [
            ...failed.map((item) => `${item.name}：${item.error}`),
            ...skipped.map((item) => `${item.name}：${item.reason}`),
            ...warnings.map((item) => `同名提醒 · ${item.summary}`),
          ]
          let text = `${verb}完成 ${done.length} 个`
          if (failed.length > 0) text += `，失败 ${failed.length} 个`
          if (skipped.length > 0) text += `，跳过 ${skipped.length} 个`
          // 一个推荐都没装成（全都已安装）时，别让用户以为出错了。
          if (done.length === 0 && failed.length === 0 && skipped.length > 0) {
            text = `推荐的技能都已安装，无需重复操作（${skipped.length} 个）`
          }
          return {
            tone: failed.length > 0 ? 'danger' : warnings.length > 0 ? 'warn' : 'ok',
            text,
            details,
          }
        }
        case 'check':
          if (result?.firstCheck) return { tone: 'ok', text: `已建立基线（${String(result.sha).slice(0, 7)}）` }
          return result?.changed
            ? { tone: 'ok', text: `发现新版本 ${String(result?.sha).slice(0, 7)}` }
            : { tone: 'ok', text: '已是最新' }
        case 'probe': {
          const names = result?.candidates ?? []
          if (result?.mode === 'off') return { tone: 'ok', text: '加速地址已关闭，只走直连' }
          return {
            tone: names.length > 0 ? 'ok' : 'warn',
            text: names.length > 0
              ? `测速完成，优先使用 ${String(result?.label || names[0])}`
              : '所有加速地址都没通过探测，将按默认顺序逐个尝试',
            details: names.length > 0 ? [`候选顺序：${names.join(' → ')}`] : [],
          }
        }
        case 'conflicts': {
          const found = result?.conflicts ?? []
          return {
            tone: found.length > 0 ? 'danger' : 'ok',
            text: found.length > 0 ? `检测到 ${found.length} 个同名技能冲突` : '没有检测到同名技能冲突',
            details: found.map((item) => item.summary),
          }
        }
        case 'enable': return { tone: 'ok', text: '已启用，技能清单会立即生效' }
        case 'disable': return { tone: 'ok', text: '已停用，技能清单会立即移除' }
        case 'remove': return { tone: 'ok', text: '已卸载' }
        case 'adopt': return { tone: 'ok', text: '已接管，可以开关和更新了' }
        case 'autoUpdate':
          return { tone: 'ok', text: result?.autoUpdate ? '自动更新已打开' : '自动更新已关闭' }
        default:
          return { tone: 'ok', text: '完成' }
      }
    }

    function SkillsHubPanel() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(null)
      const [selected, setSelected] = useState('')
      const [confirming, setConfirming] = useState('')

      // 组件卸载后不再写状态；busyRef 用来同步拦截重复点击（state 更新是异步的）。
      const mounted = useRef(true)
      const busyRef = useRef(false)

      useEffect(() => () => { mounted.current = false }, [])

      const refresh = useCallback(async () => {
        try {
          const payload = await requestJson(ENDPOINT_STATE, { cache: 'no-store' })
          if (!mounted.current) return
          setData(payload)
          setError('')
        } catch (cause) {
          if (mounted.current) setError(cause.message)
        }
      }, [])

      useEffect(() => {
        refresh()
        // 页面隐藏时暂停轮询，回来立刻补一次，避免后台标签页一直打接口。
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) refresh()
        }, POLL_MS)
        const onVisibility = () => {
          if (typeof document !== 'undefined' && !document.hidden) refresh()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [refresh])

      const act = useCallback(async (action, body = {}, name = '') => {
        if (busyRef.current) return
        busyRef.current = true
        setBusy({ action, name })
        setNotice(null)
        try {
          const payload = await requestJson(ENDPOINT_ACTION, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...body }),
          }, SLOW_ACTIONS.has(action) ? ACTION_TIMEOUT_MS : READ_TIMEOUT_MS)
          if (!mounted.current) return
          setNotice(noticeFor(action, payload.result))
          if (action === 'remove' && body.name === selected) setSelected('')
          setConfirming('')
          await refresh()
        } catch (cause) {
          if (mounted.current) setNotice({ tone: 'danger', text: cause.message })
        } finally {
          busyRef.current = false
          if (mounted.current) setBusy(null)
        }
      }, [refresh, selected])

      const skills = Array.isArray(data?.skills) ? data.skills : []
      const counts = data?.counts ?? { total: skills.length, installed: 0, enabled: 0, updatable: 0, missing: 0, unmanaged: 0, conflicts: 0 }

      // 分组结果随技能列表变化，避免每次渲染重复过滤。
      const grouped = useMemo(() => GROUPS
        .map((group) => ({ ...group, items: skills.filter((skill) => skill.rating === group.rating) }))
        .filter((group) => group.items.length > 0), [skills])

      if (data === null) {
        return h('div', { style: S.root },
          error
            ? h('div', { style: { ...S.notice, color: T.danger } }, `${TEXT.loadFailed}：${error}`)
            : null,
          error
            ? h(Button, { onClick: refresh }, TEXT.retry)
            : h('div', { style: { color: T.muted } }, TEXT.loading),
        )
      }

      const summary = [
        `共 ${counts.total} 个`,
        `已安装 ${counts.installed}`,
        `启用 ${counts.enabled}`,
        counts.missing > 0 ? `缺失 ${counts.missing}` : null,
        counts.unmanaged > 0 ? `未托管 ${counts.unmanaged}` : null,
        counts.updatable > 0 ? `可更新 ${counts.updatable}` : null,
        counts.conflicts > 0 ? `冲突 ${counts.conflicts}` : null,
      ].filter(Boolean).join(' · ')

      const conflicts = Array.isArray(data.conflicts) ? data.conflicts : []
      const recommendedPending = Number(data.recommended?.pending ?? 0)
      const recommendedTotal = Number(data.recommended?.total ?? 0)
      const mirrorLabel = describeMirror(data.mirror)
      const busyText = busy
        ? `处理中：${ACTION_LABELS[busy.action] ?? busy.action}${busy.name ? ` ${busy.name}` : ''}`
        : ''

      return h('div', { style: S.root },
        h('div', { style: S.header },
          h('div', null,
            h('h3', { style: S.title }, TEXT.title),
            h('p', { style: S.sub }, `来源 ${data.source?.label ?? '未知'}@${data.source?.ref ?? '?'} · ${summary}`),
            h('p', { style: S.faint },
              `${TEXT.skillDirectory} ${data.paths?.skillsRoot ?? ''} · 下载线路 ${mirrorLabel}`),
          ),
          h('div', { style: S.toolbar },
            h('span', { style: S.statusRow },
              h(Switch, {
                checked: Boolean(data.autoUpdate),
                label: TEXT.autoUpdate,
                disabled: Boolean(busy),
                onChange: (next) => act('autoUpdate', { enabled: next }),
              }),
              TEXT.autoUpdate,
              data.checkedAt
                ? h('span', { style: S.previewMeta }, `· ${TEXT.lastChecked} ${new Date(data.checkedAt).toLocaleString()}`)
                : null,
            ),
            h(Button, {
              tone: recommendedPending > 0 ? 'primary' : 'plain',
              busy: busy?.action === 'installRecommended',
              disabled: Boolean(busy) || recommendedPending === 0,
              title: recommendedPending === 0
                ? `推荐技能（共 ${recommendedTotal} 个）都已安装`
                : `一次装好还没安装的 ${recommendedPending} 个推荐技能`,
              onClick: () => act('installRecommended'),
            }, busy?.action === 'installRecommended' ? TEXT.installRecommendedBusy : TEXT.installRecommended),
            h(Button, {
              busy: busy?.action === 'check' && busy.name === '',
              disabled: Boolean(busy),
              onClick: () => act('check'),
            }, busy?.action === 'check' ? TEXT.checking : TEXT.check),
            h(Button, {
              busy: busy?.action === 'conflicts' && busy.name === '',
              disabled: Boolean(busy),
              onClick: () => act('conflicts'),
            }, busy?.action === 'conflicts' ? TEXT.detecting : TEXT.conflicts),
            h(Button, {
              busy: busy?.action === 'probe',
              disabled: Boolean(busy),
              title: '重新探测下载地址，选出最快的线路',
              onClick: () => act('probe'),
            }, busy?.action === 'probe' ? TEXT.probing : TEXT.probe),
            h(Button, {
              disabled: Boolean(busy) || counts.installed === 0,
              title: counts.installed === 0 ? '还没有安装任何技能' : '更新全部已安装技能',
              onClick: () => act('update'),
            }, TEXT.updateAll),
            h(Button, { disabled: Boolean(busy), onClick: refresh }, TEXT.refresh),
          ),
        ),
        error ? h('div', { role: 'alert', style: { ...S.notice, color: T.danger } }, `刷新失败：${error}`) : null,
        notice
          ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, color: toneColor(notice.tone) } },
            notice.text,
            notice.details?.length > 0
              ? h('ul', { style: S.details }, notice.details.map((line) => h('li', { key: line }, line)))
              : null,
          )
          : null,
        busyText
          ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, color: T.muted } },
            `${busyText}…其他行暂不可操作`)
          : null,
        conflicts.length > 0
          ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, borderColor: T.danger } },
            h('strong', { style: { color: T.danger } }, `检测到 ${conflicts.length} 个同名冲突`),
            h('span', { style: { color: T.muted } }, '：这些名字已经被已有技能占用，安装后两者只能有一个生效。'),
            h('ul', { style: S.details }, conflicts.map((item) => h('li', { key: item.name }, item.summary))),
          )
          : null,
        h('div', { style: S.list },
          grouped.map((group) => h('div', { key: group.rating },
            h('div', { style: S.groupHeader },
              h('span', { style: { ...S.groupTitle, color: toneColor(ratingTone(group.rating)) } }, group.title),
              h('span', { style: S.groupHint }, group.hint),
            ),
            group.items.map((skill) => h('div', { key: skill.name },
              h(SkillRow, {
                skill,
                busy,
                active: selected === skill.name,
                confirming,
                onAction: act,
                onConfirm: (name) => setConfirming(name),
                onCancelConfirm: () => setConfirming(''),
                onPreview: (name) => setSelected(selected === name ? '' : name),
              }),
              selected === skill.name
                ? h(Preview, {
                  name: skill.name,
                  // 只要内容或状态变化，就重新拉一次预览。
                  rev: `${skill.sha}:${skill.updatedAt}:${skill.enabled}:${skill.installed}:${skill.missing}`,
                  onClose: () => setSelected(''),
                })
                : null,
            )),
          )),
          skills.length === 0 ? h('div', { style: S.empty }, TEXT.noSkills) : null,
        ),
      )
    }

    // ===== 注册 =====

    return {
      name: 'dsh-anthropic-skills',
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx?.slots
        if (!slots) return
        try {
          slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: 'anthropic-skills',
            order: 42,
            label: TEXT.title,
          }, () => h(ErrorBoundary, null, h(SkillsHubPanel))))
        } catch (error) {
          if (typeof console !== 'undefined' && console.error) {
            console.error('[anthropic-skills] 注册设置页失败：', error)
          }
        }
      },
    }
  },
})
