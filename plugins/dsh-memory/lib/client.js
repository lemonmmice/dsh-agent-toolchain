/**
 * dsh-memory — client half (browser bundle, hand-built for the
 * __ModuleLoader__ format; no build step).
 *
 * Mounts the 「长期记忆」 sidebar entry and a center-column inspection panel:
 * - Scope / kind / class filter & live hybrid search test
 * - Left memory list (pinned, ACT-R cognitive activation, supersede badge)
 * - Right detail inspector (full value, evidence, supersede history chain, archive/forget action)
 * - One-click consolidate preview/apply & semantic vector queue trigger
 * Talks only to same-origin /api/dsh-memory/* (loopback fenced on the host).
 */
window.__ModuleLoader__.load({
  id: '@dsh-agent-toolchain/dsh-memory',
  factory: () => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const API = '/api/dsh-memory'
    const ENTRY_SEL = '[data-dsh-memory-entry]'

    const CSS = `
[data-dsh-memory-view]{position:absolute;inset:0;z-index:60;display:none;flex-direction:column;
background:var(--dsw-alias-bg-base,#171a21);color:var(--dsw-alias-fg-base,#e6e6e6);font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
html[data-dsh-memory-active] [data-dsh-memory-view]{display:flex}
.dmem-toolbar{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-subtle,#2a2e37);flex-wrap:wrap}
.dmem-title{font-weight:600;font-size:14px}
.dmem-stats{color:var(--dsw-alias-fg-muted,#9aa0aa);font-size:12px;white-space:nowrap}
.dmem-input,.dmem-select{background:var(--dsw-alias-bg-elevated,#20242c);border:1px solid var(--dsw-alias-border-subtle,#2a2e37);color:inherit;border-radius:6px;padding:4px 8px;font:inherit}
.dmem-input{min-width:180px}
.dmem-btn{background:var(--dsw-alias-bg-elevated,#20242c);border:1px solid var(--dsw-alias-border-subtle,#2a2e37);color:inherit;border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit}
.dmem-btn:hover{background:var(--dsw-alias-bg-hover,#262b35)}
.dmem-btn-primary{background:#1d4ed8;border-color:#1d4ed8;color:#fff}
.dmem-btn-primary:hover{background:#2563eb;border-color:#2563eb}
.dmem-btn-danger:hover{border-color:#c0392b;color:#e74c3c}
.dmem-close{margin-left:auto;font-size:16px;line-height:1;padding:4px 8px}
.dmem-banner{display:none;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-subtle,#2a2e37);background:var(--dsw-alias-bg-elevated,#1b1f26);font-size:12px;color:#93c5fd}
.dmem-banner[data-on]{display:block}
.dmem-body{flex:1;display:flex;overflow:hidden}
.dmem-list{width:360px;min-width:260px;border-right:1px solid var(--dsw-alias-border-subtle,#2a2e37);overflow:auto;padding:8px}
.dmem-item{display:block;width:100%;text-align:left;background:var(--dsw-alias-bg-elevated,#20242c);border:1px solid var(--dsw-alias-border-subtle,#2a2e37);border-radius:6px;color:inherit;cursor:pointer;font:inherit;padding:8px 10px;margin-bottom:6px}
.dmem-item:hover{background:var(--dsw-alias-bg-hover,#262b35)}
.dmem-item[data-active]{border-color:#60a5fa}
.dmem-item-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-weight:600;font-size:12.5px}
.dmem-item-sub{color:var(--dsw-alias-fg-muted,#9aa0aa);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
.dmem-badges{display:flex;gap:4px;margin-top:4px;flex-wrap:wrap}
.dmem-chip{font-size:10.5px;padding:0 6px;border-radius:4px;background:#33363f;color:#cbd5e1}
.dmem-chip[data-k="pinned"]{background:#1e3a8a;color:#93c5fd}
.dmem-chip[data-k="semantic"]{background:#1b4d3a;color:#4ade80}
.dmem-chip[data-k="fact"]{background:#3f2e18;color:#fcd34d}
.dmem-chip[data-k="pitfall"]{background:#5c1d24;color:#fca5a5}
.dmem-detail{flex:1;overflow:auto;padding:12px 16px 24px}
.dmem-empty{text-align:center;color:var(--dsw-alias-fg-muted,#9aa0aa);padding:48px 12px;font-size:12.5px}
.dmem-sec{margin-top:12px}
.dmem-sec-title{font-weight:600;font-size:12px;color:var(--dsw-alias-fg-muted,#9aa0aa);margin-bottom:4px}
.dmem-pre{margin:0;padding:8px 10px;font:12px/1.55 Consolas,Menlo,monospace;color:#e2e8f0;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-elevated,#20242c);border-radius:6px;max-height:360px;overflow:auto}
.dmem-entry{display:flex;align-items:center;gap:8px;width:100%;padding:8px 10px;background:none;border:none;color:inherit;cursor:pointer;font:inherit;text-align:left}
.dmem-entry:hover{background:var(--dsw-alias-bg-hover,#20242c)}
.dmem-entry .dmem-entry-label{font-size:13px}
`

    function injectStyle() {
      if (typeof document === 'undefined' || document.getElementById('dsh-memory-style') !== null) return
      const style = document.createElement('style')
      style.id = 'dsh-memory-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function el(tag, cls, text) {
      const node = document.createElement(tag)
      if (cls) node.className = cls
      if (text !== undefined) node.textContent = text
      return node
    }

    async function apiFetch(path) {
      const r = await fetch(API + path)
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }

    async function apiPost(path, body) {
      const r = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status))
      return data
    }

    function sidebarRoot() {
      const column = document.querySelector('[data-pane="sidebar"], [class*="sidebarCol"]')
      if (column === null) return undefined
      const logoOwner = column.querySelector('[class*="logoRow"]')?.parentElement
      return logoOwner ?? column.firstElementChild
    }

    function newSessionButton(root) {
      const nested = root.querySelector('button[class*="newSession"]')
      if (nested !== null) return nested
      for (const child of root.children) {
        if (child.tagName === 'BUTTON') return child
      }
      return undefined
    }

    const ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="3.5" rx="5.5" ry="2"/><path d="M2.5 3.5v4.5c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V3.5"/><path d="M2.5 8v4.5c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V8"/></svg>'

    function createEntry(toggle) {
      const entry = document.createElement('button')
      entry.type = 'button'
      entry.dataset.dshMemoryEntry = ''
      entry.className = 'dmem-entry'
      entry.setAttribute('aria-label', '长期记忆')
      entry.innerHTML = '<span>' + ICON + '</span><span class="dmem-entry-label">长期记忆</span>'
      entry.addEventListener('click', toggle)
      return entry
    }

    function placeEntry(root, entry) {
      const button = newSessionButton(root)
      if (button === undefined) return false
      if (entry.parentElement !== root) {
        const row = button.closest('[class*="logoRow"]')
        const base = row !== null && row.parentElement === root ? row : button
        const family = Array.from(root.children).filter(
          (child) =>
            child instanceof HTMLElement &&
            child.matches('[data-dsh-taskboard-entry], [data-dsh-ssh-entry], [data-dsh-apiviz-entry], [data-dsh-postman-entry], [data-dsh-hanginsp-entry], [data-dsh-memory-entry]'),
        )
        const anchor = family.length > 0 ? family[family.length - 1].nextElementSibling : base.nextElementSibling
        root.insertBefore(entry, anchor)
      }
      return true
    }

    function mountSidebarEntry(toggle) {
      if (typeof document !== 'undefined' && document.querySelector(ENTRY_SEL) !== null) return () => {}
      const entry = createEntry(toggle)
      let root
      let placed = false
      const tryPlace = () => {
        if (root !== undefined && !root.isConnected) {
          rootObserver.disconnect()
          root = undefined
          placed = false
        }
        if (placed) {
          if (document.body.contains(entry)) return
          rootObserver.disconnect()
          root = undefined
          placed = false
        }
        root ??= sidebarRoot()
        if (root === undefined) return
        placed = placeEntry(root, entry)
        if (placed) rootObserver.observe(root, { childList: true, subtree: true })
      }
      const waitObserver = new MutationObserver(() => tryPlace())
      waitObserver.observe(document.body, { childList: true, subtree: true })
      const rootObserver = new MutationObserver(() => {
        if (root === undefined || !root.isConnected) {
          placed = false
          tryPlace()
          return
        }
        if (!root.contains(entry)) placed = placeEntry(root, entry)
      })
      tryPlace()
      return () => {
        waitObserver.disconnect()
        rootObserver.disconnect()
        entry.remove()
      }
    }

    function centerColumn() {
      return document.querySelector('[data-pane="conversation"], [class*="centerCol"]') ?? document.body
    }

    function buildPanel() {
      const view = el('div')
      view.dataset.dshMemoryView = ''

      const toolbar = el('div', 'dmem-toolbar')
      toolbar.appendChild(el('span', 'dmem-title', '长期记忆 (dsh-memory)'))
      const statsEl = el('span', 'dmem-stats', '加载中…')
      toolbar.appendChild(statsEl)

      const scopeInput = el('input', 'dmem-input')
      scopeInput.placeholder = 'scope 过滤（空=全部）'
      scopeInput.style.minWidth = '130px'
      toolbar.appendChild(scopeInput)

      const statusSelect = el('select', 'dmem-select')
      for (const [val, label] of [['active', '活跃 (active)'], ['superseded', '已取代 (superseded)'], ['archived', '已归档 (archived)'], ['all', '全部状态']]) {
        const opt = el('option', '', label)
        opt.value = val
        statusSelect.appendChild(opt)
      }
      toolbar.appendChild(statusSelect)

      const kindSelect = el('select', 'dmem-select')
      for (const [val, label] of [['', '全部类型'], ['pitfall', '⛔ 避坑 (pitfall)'], ['convention', '约定 (convention)'], ['decision', '决策 (decision)'], ['procedural', '流程 (procedural)'], ['fact', '事实 (fact)'], ['debug', '调试 (debug)']]) {
        const opt = el('option', '', label)
        opt.value = val
        kindSelect.appendChild(opt)
      }
      toolbar.appendChild(kindSelect)

      const searchInput = el('input', 'dmem-input')
      searchInput.placeholder = '混合检索（记忆 + 工作区）…'
      toolbar.appendChild(searchInput)

      const searchBtn = el('button', 'dmem-btn dmem-btn-primary', '检索')
      toolbar.appendChild(searchBtn)
      const listBtn = el('button', 'dmem-btn', '列表刷新')
      toolbar.appendChild(listBtn)
      const consolidateBtn = el('button', 'dmem-btn', '整合预览')
      toolbar.appendChild(consolidateBtn)
      const exportBtn = el('button', 'dmem-btn', '导出 MD')
      toolbar.appendChild(exportBtn)
      const closeBtn = el('button', 'dmem-btn dmem-close', '×')
      toolbar.appendChild(closeBtn)
      view.appendChild(toolbar)

      const banner = el('div', 'dmem-banner')
      view.appendChild(banner)

      const body = el('div', 'dmem-body')
      const listEl = el('div', 'dmem-list')
      const detailEl = el('div', 'dmem-detail')
      body.appendChild(listEl)
      body.appendChild(detailEl)
      view.appendChild(body)

      const state = { open: false, items: [], selected: null, mode: 'list' }

      const showBanner = (msg) => {
        if (!msg) {
          banner.removeAttribute('data-on')
          banner.textContent = ''
          return
        }
        banner.textContent = msg
        banner.dataset.on = '1'
      }

      const renderDetail = async (item) => {
        detailEl.textContent = ''
        if (!item) {
          detailEl.appendChild(el('div', 'dmem-empty', '选择左侧记忆或工作区分块查看完整未截断正文与演化链'))
          return
        }
        let full = item
        try {
          if (item.id) {
            const res = await apiFetch('/recall?id=' + encodeURIComponent(item.id) + '&includeHistory=1')
            if (res && res.found) full = { ...item, ...res }
          }
        } catch { /* fallback to list item */ }

        const head = el('div', 'dmem-sec')
        const titleText = full.sourceType === 'workspace'
          ? ('[工作区分块] ' + (full.relPath || full.file || full.id))
          : ('[' + (full.scope || 'global') + '] ' + (full.key || full.id))
        head.appendChild(el('div', 'dmem-title', titleText))
        detailEl.appendChild(head)

        const contentSec = el('div', 'dmem-sec')
        contentSec.appendChild(el('div', 'dmem-sec-title', '完整正文（未截断）'))
        contentSec.appendChild(el('pre', 'dmem-pre', String(full.sourceType === 'workspace' ? (full.text ?? '') : (full.value ?? ''))))
        detailEl.appendChild(contentSec)

        if (full.notApplicableWhen) {
          const naSec = el('div', 'dmem-sec')
          naSec.appendChild(el('div', 'dmem-sec-title', '不适用边界条件 (notApplicableWhen)'))
          naSec.appendChild(el('pre', 'dmem-pre', String(full.notApplicableWhen)))
          detailEl.appendChild(naSec)
        }

        if (full.evidence) {
          const evSec = el('div', 'dmem-sec')
          evSec.appendChild(el('div', 'dmem-sec-title', '验证证据 (evidence)'))
          evSec.appendChild(el('pre', 'dmem-pre', typeof full.evidence === 'string' ? full.evidence : JSON.stringify(full.evidence, null, 2)))
          detailEl.appendChild(evSec)
        }

        const metaSec = el('div', 'dmem-sec')
        metaSec.appendChild(el('div', 'dmem-sec-title', '元数据 & 评分明细'))
        const metaCopy = { ...full }
        delete metaCopy.value
        delete metaCopy.text
        delete metaCopy.history
        metaSec.appendChild(el('pre', 'dmem-pre', JSON.stringify(metaCopy, null, 2)))
        detailEl.appendChild(metaSec)

        if (Array.isArray(full.history) && full.history.length > 0) {
          const histSec = el('div', 'dmem-sec')
          histSec.appendChild(el('div', 'dmem-sec-title', '取代历史链（旧版本回溯）'))
          const histText = full.history.map((h) =>
            '[' + (h.updatedAt ? new Date(Number(h.updatedAt)).toISOString() : '?') + '] (' + h.status + ') ' + String(h.value ?? '')
          ).join('\n\n---\n\n')
          histSec.appendChild(el('pre', 'dmem-pre', histText))
          detailEl.appendChild(histSec)
        }

        if (full.sourceType !== 'workspace' && full.key && full.status === 'active') {
          const actSec = el('div', 'dmem-sec')
          const archiveBtn = el('button', 'dmem-btn dmem-btn-danger', '软归档此条记忆')
          archiveBtn.addEventListener('click', async () => {
            if (!window.confirm('确认软归档 ' + (full.scope || 'global') + '/' + full.key + '？（历史审计仍保留）')) return
            try {
              await apiPost('/forget', { key: full.key, scope: full.scope || 'global', hard: false })
              showBanner('已软归档：' + (full.scope || 'global') + '/' + full.key)
              await loadList()
            } catch (err) {
              showBanner('归档失败：' + (err instanceof Error ? err.message : String(err)))
            }
          })
          actSec.appendChild(archiveBtn)
          detailEl.appendChild(actSec)
        }
      }

      const renderList = () => {
        listEl.textContent = ''
        if (!state.items.length) {
          listEl.appendChild(el('div', 'dmem-empty', '当前条件下无记录'))
          renderDetail(null)
          return
        }
        for (const item of state.items) {
          const btn = el('button', 'dmem-item')
          if (state.selected && state.selected.id === item.id) btn.dataset.active = '1'
          const head = el('div', 'dmem-item-head')
          const isWs = item.sourceType === 'workspace'
          head.appendChild(el('span', '', isWs ? (item.file || item.relPath || 'chunk') : ((item.scope || 'global') + '/' + item.key)))
          if (item.activation != null) head.appendChild(el('span', 'dmem-stats', 'act=' + Number(item.activation).toFixed(2)))
          else if (item.score != null) head.appendChild(el('span', 'dmem-stats', 'score=' + Number(item.score).toFixed(3)))
          btn.appendChild(head)

          const preview = String(isWs ? (item.text ?? '') : (item.value ?? '')).replace(/\s+/g, ' ').slice(0, 90)
          btn.appendChild(el('div', 'dmem-item-sub', preview))

          const badges = el('div', 'dmem-badges')
          if (isWs) {
            badges.appendChild(el('span', 'dmem-chip', 'workspace' + (item.startLine ? ' L' + item.startLine : '')))
          } else {
            const clsChip = el('span', 'dmem-chip', item.memoryClass || 'fact')
            clsChip.dataset.k = item.memoryClass || 'fact'
            badges.appendChild(clsChip)
            const kindChip = el('span', 'dmem-chip', item.kind === 'pitfall' ? '⛔ pitfall' : (item.kind || 'fact'))
            if (item.kind === 'pitfall') kindChip.dataset.k = 'pitfall'
            badges.appendChild(kindChip)
            if (item.pinned) {
              const pin = el('span', 'dmem-chip', 'pinned')
              pin.dataset.k = 'pinned'
              badges.appendChild(pin)
            }
          }
          btn.appendChild(badges)
          btn.addEventListener('click', () => {
            state.selected = item
            renderList()
            void renderDetail(item)
          })
          listEl.appendChild(btn)
        }
      }

      const refreshStats = async () => {
        try {
          const s = await apiFetch('/status')
          statsEl.textContent = s.kvEntries + ' 记忆 · ' + s.chunks + ' 分块/' + (s.files ?? 0) + ' 文件 · ' + (s.embedEndpoint || 'local')
            + (s.biliCoexistence ? ' · [bili 协同已激活]' : '')
        } catch (err) {
          statsEl.textContent = '状态读取失败: ' + (err instanceof Error ? err.message : String(err))
        }
      }

      const loadList = async () => {
        state.mode = 'list'
        await refreshStats()
        const params = new URLSearchParams()
        if (scopeInput.value.trim()) params.set('scope', scopeInput.value.trim())
        if (kindSelect.value) params.set('kind', kindSelect.value)
        params.set('status', statusSelect.value || 'active')
        params.set('limit', '100')
        try {
          const res = await apiFetch('/list?' + params.toString())
          state.items = (res.memories || []).map((m) => ({ ...m, sourceType: 'memory' }))
          state.selected = state.items[0] || null
          renderList()
          void renderDetail(state.selected)
        } catch (err) {
          showBanner('读取列表失败：' + (err instanceof Error ? err.message : String(err)))
        }
      }

      const runSearch = async () => {
        const q = searchInput.value.trim()
        if (!q) return loadList()
        state.mode = 'search'
        await refreshStats()
        const params = new URLSearchParams({ query: q, k: '10' })
        if (scopeInput.value.trim()) params.set('scope', scopeInput.value.trim())
        try {
          const res = await apiFetch('/search?' + params.toString())
          state.items = res.hits || []
          state.selected = state.items[0] || null
          showBanner('混合检索 (mode=' + res.mode + ') 命中 ' + state.items.length + ' 条' + (res.freshnessNote ? ' · ' + res.freshnessNote : ''))
          renderList()
          void renderDetail(state.selected)
        } catch (err) {
          showBanner('检索失败：' + (err instanceof Error ? err.message : String(err)))
        }
      }

      searchBtn.addEventListener('click', () => void runSearch())
      searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void runSearch() })
      listBtn.addEventListener('click', () => { showBanner(''); void loadList() })
      statusSelect.addEventListener('change', () => void loadList())
      kindSelect.addEventListener('change', () => void loadList())
      exportBtn.addEventListener('click', async () => {
        try {
          const res = await apiPost('/export', {
            scope: scopeInput.value.trim() || undefined,
            includeArchived: statusSelect.value === 'all' || statusSelect.value === 'archived',
            includeHistory: true,
            writeFile: true,
          })
          showBanner('已导出 ' + res.count + ' 条记忆到：' + res.filePath)
          if (res.markdown && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
            const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = 'dsh-memories-' + (res.scope || 'all') + '.md'
            a.click()
            setTimeout(() => URL.revokeObjectURL(url), 1500)
          }
        } catch (err) {
          showBanner('导出失败：' + (err instanceof Error ? err.message : String(err)))
        }
      })
      consolidateBtn.addEventListener('click', async () => {
        try {
          const preview = await apiPost('/consolidate', { scope: scopeInput.value.trim() || undefined, dryRun: true })
          const total = (preview.expiredToArchive?.length || 0) + (preview.duplicatesToMerge?.length || 0) + (preview.staleToArchive?.length || 0)
          if (total === 0) {
            showBanner('整合预览：扫描 ' + preview.scanned + ' 条，当前无需归档或合并。')
            return
          }
          if (window.confirm('整合预览扫描 ' + preview.scanned + ' 条：待清理过期 ' + (preview.expiredToArchive?.length || 0) + ' 条、重复 ' + (preview.duplicatesToMerge?.length || 0) + ' 条、陈旧 debug ' + (preview.staleToArchive?.length || 0) + ' 条。立即执行归档？')) {
            const done = await apiPost('/consolidate', { scope: scopeInput.value.trim() || undefined, dryRun: false })
            showBanner('整合完成：已归档/合并 ' + done.archived + ' 条记忆。')
            await loadList()
          }
        } catch (err) {
          showBanner('整合失败：' + (err instanceof Error ? err.message : String(err)))
        }
      })

      const setOpen = (next) => {
        state.open = next
        if (next) {
          document.documentElement.setAttribute('data-dsh-memory-active', '')
          void loadList()
        } else {
          document.documentElement.removeAttribute('data-dsh-memory-active')
        }
      }
      closeBtn.addEventListener('click', () => setOpen(false))
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.open) setOpen(false) })

      return { view, toggle: () => setOpen(!state.open) }
    }

    let applied = false
    function apply(ctx) {
      if (applied) return
      applied = true
      try {
        injectStyle()
        const { view, toggle } = buildPanel()
        const disposers = []
        try {
          disposers.push(mountSidebarEntry(toggle))
          const column = centerColumn()
          column.appendChild(view)
          disposers.push(() => view.remove())
        } catch (err) {
          console.error('[dsh-memory] mount failed:', err)
        }
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => () => { for (const d of disposers.splice(0)) d() }, 'dsh-memory: client teardown')
        }
      } catch (err) {
        console.error('[dsh-memory] client apply failed:', err)
      }
    }

    exports.apply = apply
    exports.inject = []
    return module.exports
  },
})
