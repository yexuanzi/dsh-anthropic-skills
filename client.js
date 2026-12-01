window.__ModuleLoader__.load({
  id: 'dsh-anthropic-skills',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const ENDPOINT_STATE = '/anthropic-skills/state'
    const ENDPOINT_ACTION = '/anthropic-skills/action'
    const POLL_MS = 20_000

    /** Real theme tokens of DSH 0.2.2 with static fallbacks; a renamed token only degrades color. */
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

    const GROUPS = [
      { rating: 'recommend', title: '推荐', hint: '与本地能力互补，可以直接装' },
      { rating: 'caution', title: '注意', hint: '能装，但有运行环境或行为前提' },
      { rating: 'avoid', title: '不建议', hint: '与本地 office 家族重复，或面向 Claude 环境' },
    ]

    const toneColor = (tone) => (tone === 'ok' ? T.ok : tone === 'danger' ? T.danger : tone === 'warn' ? T.warn : T.muted)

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
      nameBtn: { fontWeight: 600, fontSize: 13, cursor: 'pointer', border: 0, background: 'transparent', color: T.text, padding: 0, textAlign: 'left' },
      nameStatic: { fontWeight: 600, fontSize: 13, color: T.muted },
      desc: { color: T.muted, fontSize: 12, margin: '3px 0 0' },
      note: { color: T.faint, fontSize: 11.5, margin: '3px 0 0' },
      badges: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
      actions: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', marginLeft: 'auto' },
      badge: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: '1px solid currentColor', whiteSpace: 'nowrap' },
      notice: { margin: '0 0 10px', padding: '8px 10px', borderRadius: 8, fontSize: 12, background: T.surface, border: `1px solid ${T.border}` },
      confirm: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: T.danger },
      preview: { padding: '10px 14px 14px', background: T.surface, borderTop: `1px solid ${T.border}` },
      previewHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 },
      pre: { background: T.codeBlock, padding: '8px 10px', borderRadius: 8, overflow: 'auto', fontSize: 11.5, lineHeight: 1.5, margin: '0 0 8px' },
      code: { background: T.inlineCode, padding: '1px 4px', borderRadius: 4, fontSize: 11.5 },
      empty: { padding: 16, color: T.muted, fontSize: 12 },
    }

    function Badge({ text, tone }) {
      return h('span', { style: { ...S.badge, color: toneColor(tone) } }, text)
    }

    function Button({ children, onClick, primary, danger, busy, disabled, title }) {
      const inert = Boolean(disabled) || Boolean(busy)
      return h('button', {
        type: 'button',
        title,
        disabled: inert,
        'aria-disabled': inert ? 'true' : 'false',
        onClick: inert ? undefined : onClick,
        style: {
          fontSize: 12, padding: '4px 12px', minHeight: 26, borderRadius: 6,
          border: `1px solid ${danger ? T.danger : primary ? T.accent : T.border}`,
          background: 'transparent',
          color: danger ? T.danger : primary ? T.accent : T.text,
          opacity: inert ? 0.45 : 1,
          cursor: inert ? 'default' : 'pointer',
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
          width: 36, height: 20, borderRadius: 999, padding: 0, position: 'relative', flex: 'none',
          border: `1px solid ${checked ? T.accent : T.border}`,
          background: checked ? T.accent : 'transparent',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.45 : 1,
          transition: 'background 120ms ease',
        },
      }, h('span', {
        style: {
          position: 'absolute', top: 2, left: checked ? 18 : 2, width: 14, height: 14,
          borderRadius: '50%', background: T.thumb, transition: 'left 120ms ease',
        },
      }))
    }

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
        if (token.startsWith('`')) nodes.push(h('code', { key: `${keyPrefix}c${index++}`, style: S.code }, token.slice(1, -1)))
        else if (token.startsWith('**')) nodes.push(h('strong', { key: `${keyPrefix}b${index++}` }, token.slice(2, -2)))
        else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          const safe = /^https?:\/\//i.test(link[2]) ? link[2] : undefined
          nodes.push(h('a', {
            key: `${keyPrefix}a${index++}`, href: safe, target: '_blank', rel: 'noreferrer',
            style: { color: safe ? T.accent : T.muted },
          }, link[1]))
        }
        last = match.index + token.length
      }
      if (last < source.length) nodes.push(source.slice(last))
      return nodes
    }

    /** Small markdown renderer: headings, lists, fences, quotes, rules, inline spans. */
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
          while (i < lines.length && !/^\s*```/.test(lines[i])) { body.push(lines[i]); i += 1 }
          i += 1
          blocks.push(h('pre', { key: key++, style: S.pre }, h('code', null, body.join('\n'))))
          continue
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading) {
          const level = heading[1].length
          blocks.push(h(`h${Math.min(6, level + 2)}`, {
            key: key++, style: { margin: level === 1 ? '4px 0 8px' : '12px 0 6px', fontSize: level <= 2 ? 15 : 13.5 },
          }, renderInline(heading[2], `h${key}`)))
          i += 1
          continue
        }
        if (/^\s*([-*+])\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*([-*+])\s+/.test(lines[i])) {
            items.push(h('li', { key: `li${key}${i}` }, renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''), `l${i}`)))
            i += 1
          }
          blocks.push(h('ul', { key: key++, style: { margin: '0 0 8px', paddingLeft: 20 } }, items))
          continue
        }
        if (/^\s*\d+\.\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
            items.push(h('li', { key: `oi${key}${i}` }, renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''), `n${i}`)))
            i += 1
          }
          blocks.push(h('ol', { key: key++, style: { margin: '0 0 8px', paddingLeft: 20 } }, items))
          continue
        }
        if (/^>\s?/.test(line)) {
          const quoted = []
          while (i < lines.length && /^>\s?/.test(lines[i])) { quoted.push(lines[i].replace(/^>\s?/, '')); i += 1 }
          blocks.push(h('blockquote', {
            key: key++, style: { margin: '0 0 8px', paddingLeft: 10, borderLeft: `3px solid ${T.border}`, color: T.muted },
          }, renderInline(quoted.join(' '), `q${key}`)))
          continue
        }
        if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
          blocks.push(h('hr', { key: key++, style: { border: 0, borderTop: `1px solid ${T.border}`, margin: '10px 0' } }))
          i += 1
          continue
        }
        if (line.trim() === '') { i += 1; continue }
        const paragraph = [line]
        i += 1
        while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,6}\s|>\s?|\s*[-*+]\s+|\s*\d+\.\s|\s*```)/.test(lines[i])) {
          paragraph.push(lines[i])
          i += 1
        }
        blocks.push(h('p', { key: key++, style: { margin: '0 0 8px' } }, renderInline(paragraph.join(' '), `p${key}`)))
      }
      return blocks
    }

    /** Preview re-reads whenever `rev` changes, so it cannot show stale content. */
    function Preview({ name, rev, onClose }) {
      const [state, setState] = useState({ loading: true, text: '', error: '', where: '' })
      useEffect(() => {
        let alive = true
        setState({ loading: true, text: '', error: '', where: '' })
        fetch(ENDPOINT_ACTION, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'preview', name }),
        })
          .then((response) => response.json())
          .then((payload) => {
            if (!alive) return
            if (!payload.ok) throw new Error(payload.error || '预览失败')
            setState({ loading: false, text: payload.result.text, error: '', where: payload.result.where })
          })
          .catch((error) => { if (alive) setState({ loading: false, text: '', error: error.message, where: '' }) })
        return () => { alive = false }
      }, [name, rev])

      return h('div', { style: S.preview },
        h('div', { style: S.previewHead },
          h('strong', { style: { fontSize: 12.5 } }, `SKILL.md · ${name}`),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            state.where ? h('span', { style: { color: T.faint, fontSize: 11 } }, state.where === 'store' ? '已停用目录' : '技能目录') : null,
            h(Button, { onClick: onClose }, '收起'),
          ),
        ),
        state.loading ? h('div', { style: { color: T.muted } }, '读取中…') : null,
        state.error ? h('div', { role: 'alert', style: { color: T.danger } }, state.error) : null,
        state.text ? h('div', null, renderMarkdown(state.text)) : null,
      )
    }

    function SkillRow({ skill, busy, confirming, active, onAction, onConfirm, onCancelConfirm, onPreview }) {
      const rowBusy = Boolean(busy) && busy.key?.startsWith(`${skill.name}:`)
      const anyBusy = Boolean(busy)
      const downloadBusy = anyBusy && (busy.action === 'install' || busy.action === 'update')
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

      return h('div', { style: { ...S.row, ...(active ? S.rowActive : null) } },
        h('div', { style: S.rowMain },
          h('div', { style: S.badges },
            canPreview
              ? h('button', { type: 'button', style: S.nameBtn, onClick: () => onPreview(skill.name) }, skill.name)
              : h('span', { style: S.nameStatic, title: '安装后可预览' }, skill.name),
            badges.map((badge) => h(Badge, { key: badge.text, text: badge.text, tone: badge.tone })),
          ),
          h('p', { style: S.desc }, skill.desc),
          skill.note ? h('p', { style: S.note }, skill.note) : null,
          skill.conflict
            ? h('p', { style: { ...S.note, color: T.danger } }, `冲突：${skill.conflict.summary}`)
            : null,
        ),
        h('div', { style: S.actions },
          confirming === skill.name
            ? h('span', { style: S.confirm },
              '删除后需要重新下载，确认？',
              h(Button, { danger: true, disabled: rowBusy, onClick: () => onAction('remove', { name: skill.name }) }, '确认删除'),
              h(Button, { disabled: rowBusy, onClick: onCancelConfirm }, '取消'),
            )
            : [
              skill.installed || skill.missing
                ? h(Switch, {
                  key: 'switch',
                  checked: skill.enabled,
                  label: `${skill.enabled ? '停用' : '启用'} ${skill.name}`,
                  disabled: rowBusy || downloadBusy || skill.missing,
                  onChange: (next) => onAction(next ? 'enable' : 'disable', { name: skill.name }),
                })
                : null,
              !skill.installed && !skill.missing
                ? h(Button, {
                  key: 'install', primary: true, busy: rowBusy && busy.action === 'install',
                  disabled: anyBusy && !rowBusy,
                  onClick: () => onAction('install', { names: [skill.name] }),
                }, rowBusy && busy.action === 'install' ? '安装中…' : '安装')
                : null,
              skill.missing
                ? h(Button, {
                  key: 'reinstall', primary: true, busy: rowBusy && busy.action === 'install',
                  disabled: anyBusy && !rowBusy,
                  onClick: () => onAction('install', { names: [skill.name] }),
                }, '重新安装')
                : null,
              skill.unmanaged
                ? h(Button, { key: 'adopt', disabled: anyBusy && !rowBusy, onClick: () => onAction('adopt', { name: skill.name }) }, '接管')
                : null,
              skill.installed && !skill.unmanaged && skill.updateAvailable
                ? h(Button, {
                  key: 'update', primary: true, busy: rowBusy && busy.action === 'update',
                  disabled: anyBusy && !rowBusy,
                  onClick: () => onAction('update', { names: [skill.name] }),
                }, rowBusy && busy.action === 'update' ? '更新中…' : '更新')
                : null,
              skill.installed && !skill.unmanaged
                ? h(Button, {
                  key: 'remove', danger: true, disabled: rowBusy,
                  onClick: () => onConfirm(skill.name),
                }, '卸载')
                : null,
            ],
        ),
      )
    }

    function SkillsHubPanel() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(null)
      const [selected, setSelected] = useState('')
      const [confirming, setConfirming] = useState('')
      const mounted = useRef(true)

      useEffect(() => () => { mounted.current = false }, [])

      const refresh = useCallback(async () => {
        try {
          const response = await fetch(ENDPOINT_STATE, { cache: 'no-store' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const payload = await response.json()
          if (!mounted.current) return
          if (!payload.ok) throw new Error(payload.error || '读取状态失败')
          setData(payload)
          setError('')
        } catch (cause) {
          if (mounted.current) setError(cause.message)
        }
      }, [])

      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, POLL_MS)
        return () => clearInterval(timer)
      }, [refresh])

      const act = useCallback(async (action, body = {}, rowKey) => {
        setBusy({ key: rowKey ? `${rowKey}:${action}` : action, action })
        setNotice(null)
        try {
          const response = await fetch(ENDPOINT_ACTION, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...body }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`)
          const result = payload.result
          if (action === 'install' || action === 'update') {
            const done = result?.installed ?? []
            const failed = result?.failed ?? []
            setNotice({
              tone: failed.length > 0 ? 'danger' : 'ok',
              text: `${action === 'install' ? '安装' : '更新'}完成 ${done.length} 个${failed.length > 0 ? `，失败 ${failed.length} 个` : ''}`,
              details: failed.map((item) => `${item.name}：${item.error}`),
            })
          } else if (action === 'check') {
            setNotice({ tone: result?.firstCheck ? 'ok' : 'ok', text: result?.firstCheck ? `已建立基线（${String(result.sha).slice(0, 7)}）` : result?.changed ? `发现新版本 ${String(result.sha).slice(0, 7)}` : '已是最新' })
          } else if (action === 'conflicts') {
            const found = result?.conflicts ?? []
            setNotice({
              tone: found.length > 0 ? 'danger' : 'ok',
              text: found.length > 0 ? `检测到 ${found.length} 个与本地技能同名的冲突` : '没有检测到同名冲突',
              details: found.map((item) => item.summary),
            })
          } else if (action === 'enable') setNotice({ tone: 'ok', text: '已启用，技能清单会立即生效' })
          else if (action === 'disable') setNotice({ tone: 'ok', text: '已停用，技能清单会立即移除' })
          else if (action === 'remove') setNotice({ tone: 'ok', text: '已卸载' })
          else if (action === 'adopt') setNotice({ tone: 'ok', text: '已接管，可以开关和更新了' })
          else if (action === 'autoUpdate') setNotice({ tone: 'ok', text: result?.autoUpdate ? '自动更新已打开' : '自动更新已关闭' })
          if (action === 'remove' && body.name === selected) setSelected('')
          setConfirming('')
          await refresh()
        } catch (cause) {
          if (mounted.current) setNotice({ tone: 'danger', text: cause.message })
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [refresh, selected])

      const skills = data?.skills ?? []
      const counts = data?.counts
      const grouped = useMemo(() => GROUPS
        .map((group) => ({ ...group, items: skills.filter((skill) => skill.rating === group.rating) }))
        .filter((group) => group.items.length > 0), [skills])

      if (data === null) {
        return h('div', { style: S.root },
          error ? h('div', { style: { ...S.notice, color: T.danger } }, `读取技能状态失败：${error}`) : null,
          error ? h(Button, { onClick: refresh }, '重试') : h('div', { style: { color: T.muted } }, '加载技能状态…'),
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
      const conflicts = data.conflicts ?? []

      return h('div', { style: S.root },
        h('div', { style: S.header },
          h('div', null,
            h('h3', { style: S.title }, 'Anthropic 技能'),
            h('p', { style: S.sub }, `来源 ${data.source.label}@${data.source.ref} · ${summary}`),
            h('p', { style: S.faint }, `技能目录 ${data.paths.skillsRoot}`),
          ),
          h('div', { style: S.toolbar },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, color: T.muted, fontSize: 12 } },
              h(Switch, {
                checked: Boolean(data.autoUpdate),
                label: '自动更新',
                disabled: Boolean(busy),
                onChange: (next) => act('autoUpdate', { enabled: next }),
              }),
              '自动更新',
              data.checkedAt ? h('span', { style: { color: T.faint } }, `· 上次检查 ${new Date(data.checkedAt).toLocaleString()}`) : null,
            ),
            h(Button, { busy: Boolean(busy), onClick: () => act('check') }, busy?.action === 'check' ? '检查中…' : '检查更新'),
            h(Button, { busy: Boolean(busy), onClick: () => act('conflicts') }, busy?.action === 'conflicts' ? '检测中…' : '检测冲突'),
            h(Button, {
              busy: busy?.action === 'update' && !busy.key?.includes(':'),
              disabled: counts.installed === 0,
              title: counts.installed === 0 ? '还没有安装任何技能' : '更新全部已安装技能',
              onClick: () => act('update'),
            }, '更新已安装'),
            h(Button, { disabled: Boolean(busy), onClick: refresh }, '刷新'),
          ),
        ),
        error ? h('div', { role: 'alert', style: { ...S.notice, color: T.danger } }, `刷新失败：${error}`) : null,
        notice
          ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, color: toneColor(notice.tone) } },
            notice.text,
            notice.details?.length > 0
              ? h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } }, notice.details.map((line) => h('li', { key: line }, line)))
              : null,
          )
          : null,
        busy ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, color: T.muted } }, '处理中…其他行的开关仍可使用') : null,
        conflicts.length > 0
          ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.notice, borderColor: T.danger } },
            h('strong', { style: { color: T.danger } }, `检测到 ${conflicts.length} 个同名冲突`),
            h('span', { style: { color: T.muted } }, '：这些名字本地已经有技能，安装后两者只能有一个生效。'),
            h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } }, conflicts.map((item) => h('li', { key: item.name }, item.summary))),
          )
          : null,
        h('div', { style: S.list },
          grouped.map((group) => h('div', { key: group.rating },
            h('div', { style: S.groupHeader },
              h('span', { style: { ...S.groupTitle, color: toneColor(group.rating === 'recommend' ? 'ok' : group.rating === 'avoid' ? 'danger' : 'warn') } }, group.title),
              h('span', { style: S.groupHint }, group.hint),
            ),
            group.items.map((skill) => h('div', { key: skill.name },
              h(SkillRow, {
                skill,
                busy,
                active: selected === skill.name,
                confirming,
                onAction: (action, body) => act(action, body, action === 'remove' || action === 'enable' || action === 'disable' ? skill.name : undefined),
                onConfirm: (name) => setConfirming(name),
                onCancelConfirm: () => setConfirming(''),
                onPreview: (name) => setSelected(selected === name ? '' : name),
              }),
              selected === skill.name
                ? h(Preview, {
                  name: skill.name,
                  rev: `${skill.updatedAt}:${skill.enabled}:${skill.installed}`,
                  onClose: () => setSelected(''),
                })
                : null,
            )),
          )),
          skills.length === 0 ? h('div', { style: S.empty }, '没有可管理的技能') : null,
        ),
      )
    }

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
            label: 'Anthropic 技能',
          }, SkillsHubPanel))
        } catch (error) {
          if (typeof console !== 'undefined' && console.error) console.error('[anthropic-skills] 注册设置页失败:', error)
        }
      },
    }
  },
})
