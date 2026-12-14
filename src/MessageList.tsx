import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Markdown } from './Markdown'
import {
  ImageLightbox,
  ImageThumbs,
  copyImageToClipboard,
} from './ImageLightbox'

export type ChatTool = {
  name: string
  summary: string
  result?: string
}

export type ChatBlock = {
  historyIndex?: number
  kind: 'user' | 'assistant' | 'work' | 'compact'
  role: string
  text?: string
  images?: string[]
  files?: { name: string; kind: string }[]
  label?: string
  thinking?: string[]
  tools?: ChatTool[]
  timestamp?: string | number | null
  model?: string | null
  durationMs?: number | null
  thinkingMs?: number | null
}

type Turn =
  | { type: 'user'; block: ChatBlock }
  | { type: 'compact'; block: ChatBlock }
  | { type: 'assistant'; steps: ChatBlock[] }

function formatClock(ts: string | number | null | undefined) {
  if (ts == null) return null
  const d = new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatDur(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  return `${m}m ${rem}s`
}

/** /compact continuation payload — fold into a card, don't dump into the chat. */
function isCompactContinuation(text: string) {
  const t = String(text || '').trim()
  if (!t) return false
  if (/^This session is being continued from a previous conversation/i.test(t)) {
    return true
  }
  return (
    /ran out of context/i.test(t) &&
    /Primary Request and Intent:/i.test(t) &&
    /Continue the conversation from where it left off/i.test(t)
  )
}

function compactSummaryBody(text: string) {
  let t = String(text || '')
  t = t.replace(
    /^This session is being continued from a previous conversation[\s\S]*?\n\n/,
    '',
  )
  t = t.replace(/<\/?summary>/gi, '')
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
  t = t.replace(/\n*The messages after this summary[\s\S]*$/i, '')
  t = t.replace(
    /\n*Continue the conversation from where it left off[\s\S]*$/i,
    '',
  )
  return t.replace(/\n{3,}/g, '\n\n').trim()
}

/** Normalize live + history so compact blobs never render as normal bubbles. */
function normalizeMessages(messages: ChatBlock[]): ChatBlock[] {
  return messages.map((m) => {
    if (m.kind === 'compact') return m
    if (
      (m.kind === 'user' || m.kind === 'assistant') &&
      m.text &&
      isCompactContinuation(m.text)
    ) {
      return {
        ...m,
        kind: 'compact',
        role: 'system',
        text: compactSummaryBody(m.text) || m.text,
        images: [],
        files: [],
      }
    }
    return m
  })
}

/** Group flat blocks into Codex-like turns (user → assistant staircase). */
function groupTurns(messages: ChatBlock[]): Turn[] {
  const turns: Turn[] = []
  let i = 0
  const list = normalizeMessages(messages)
  while (i < list.length) {
    const m = list[i]
    if (m.kind === 'compact') {
      turns.push({ type: 'compact', block: m })
      i += 1
      continue
    }
    if (m.kind === 'user') {
      turns.push({ type: 'user', block: m })
      i += 1
      continue
    }
    const steps: ChatBlock[] = []
    while (
      i < list.length &&
      list[i].kind !== 'user' &&
      list[i].kind !== 'compact'
    ) {
      steps.push(list[i])
      i += 1
    }
    if (steps.length) turns.push({ type: 'assistant', steps: dedupeAssistantSteps(steps) })
  }
  return turns
}

/** Drop flattened duplicate assistant bubbles; keep the markdown-rich copy. */
function dedupeAssistantSteps(steps: ChatBlock[]): ChatBlock[] {
  const out: ChatBlock[] = []
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
  const overlap = (a: string, b: string) => {
    const na = norm(a)
    const nb = norm(b)
    if (!na || !nb) return 0
    if (na === nb || na.includes(nb) || nb.includes(na)) return 1
    const wa = new Set(na.split(' ').filter((w) => w.length > 1))
    const wb = new Set(nb.split(' ').filter((w) => w.length > 1))
    if (!wa.size || !wb.size) return 0
    let hit = 0
    for (const w of wa) if (wb.has(w)) hit += 1
    return hit / Math.min(wa.size, wb.size)
  }
  for (const step of steps) {
    if (step.kind !== 'assistant' || !step.text) {
      out.push(step)
      continue
    }
    let merged = false
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].kind === 'user' || out[i].kind === 'compact') break
      if (out[i].kind !== 'assistant' || !out[i].text) continue
      const a = out[i].text || ''
      const b = step.text
      if (overlap(a, b) < 0.72) break
      const aNl = (a.match(/\n/g) || []).length
      const bNl = (b.match(/\n/g) || []).length
      out[i] = {
        ...out[i],
        ...step,
        text: aNl !== bNl ? (aNl > bNl ? a : b) : a.length >= b.length ? a : b,
      }
      merged = true
      break
    }
    if (!merged) out.push(step)
  }
  return out
}

function turnMeta(steps: ChatBlock[]) {
  const last =
    [...steps].reverse().find((s) => s.kind === 'assistant') ||
    steps[steps.length - 1]
  const model = steps.map((s) => s.model).find(Boolean) || null
  const clock = formatClock(last?.timestamp)
  let durationMs: number | null = null
  for (const s of steps) {
    if (s.kind === 'assistant' && s.durationMs && s.durationMs > (durationMs || 0)) {
      durationMs = s.durationMs
    }
  }
  if (durationMs == null) {
    let think = 0
    for (const s of steps) {
      if (s.thinkingMs) think += s.thinkingMs
    }
    if (think > 0) durationMs = think
  }
  const bits: string[] = []
  if (clock) bits.push(clock)
  if (model) bits.push(model)
  const dur = formatDur(durationMs)
  if (dur) bits.push(`Worked ${dur}`)
  return bits.join(' · ')
}

type Props = {
  messages: ChatBlock[]
  onToast?: (msg: string, error?: boolean) => void
}

type ImgMenu = { x: number; y: number; src: string }

async function copyText(text: string) {
  const value = String(text || '')
  if (!value) throw new Error('没有可复制的内容')
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = value
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  document.body.removeChild(ta)
}

function CopyBtn({
  text,
  onToast,
  className = '',
}: {
  text: string
  onToast?: (msg: string, error?: boolean) => void
  className?: string
}) {
  if (!text.trim()) return null
  return (
    <button
      type="button"
      className={`msg-copy-btn ${className}`.trim()}
      title="复制内容"
      aria-label="复制内容"
      onClick={(e) => {
        e.stopPropagation()
        void copyText(text)
          .then(() => onToast?.('已复制'))
          .catch((err) =>
            onToast?.(err instanceof Error ? err.message : String(err), true),
          )
      }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
        <rect
          x="9"
          y="9"
          width="11"
          height="11"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
      <span>复制</span>
    </button>
  )
}

function WorkStep({ m }: { m: ChatBlock }) {
  // Collapsed by default during streaming and after the turn finishes;
  // user can expand to inspect thinking / tool calls.
  const [open, setOpen] = useState(false)
  const toolCount = m.tools?.length || 0
  const thinkCount = m.thinking?.length || 0
  const dur = formatDur(m.thinkingMs || m.durationMs)
  return (
    <details
      className="step-fold"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <span className="work-arrow">▸</span>
        <span className="work-label">{m.label || '思考与工具'}</span>
        <span className="work-meta">
          {thinkCount ? `${thinkCount} 段思考` : ''}
          {thinkCount && toolCount ? ' · ' : ''}
          {toolCount ? `${toolCount} 次工具` : ''}
          {dur ? ` · ${dur}` : ''}
        </span>
      </summary>
      <div className="work-body">
        {(m.thinking || []).map((t, ti) => (
          <div key={`t-${ti}`} className="work-thinking">
            <div className="work-sub">Thinking</div>
            <pre>{t}</pre>
          </div>
        ))}
        {(m.tools || []).map((tool, ti) => (
          <div key={`tool-${ti}`} className="work-tool">
            <div className="work-sub">
              <span className="tool-name">
                {tool.name === 'result' ? 'Tool result' : tool.name}
              </span>
              {tool.summary ? (
                <span className="tool-sum">{tool.summary}</span>
              ) : null}
            </div>
            {tool.result ? <pre className="tool-result">{tool.result}</pre> : null}
          </div>
        ))}
      </div>
    </details>
  )
}

function CompactCard({
  m,
  onToast,
}: {
  m: ChatBlock
  onToast?: (msg: string, error?: boolean) => void
}) {
  const clock = formatClock(m.timestamp)
  const body = String(m.text || '').trim()
  return (
    <div
      data-history-index={m.historyIndex}
      className="turn turn-compact"
    >
      <details className="compact-fold">
        <summary>
          <span className="compact-badge">上下文已压缩</span>
          <span className="compact-hint">点击展开摘要</span>
          <span className="work-arrow">▸</span>
        </summary>
        <div className="compact-body">
          {body ? <Markdown text={body} /> : <p className="compact-empty">（无摘要正文）</p>}
          <div className="compact-actions">
            <CopyBtn text={body} onToast={onToast} />
          </div>
        </div>
      </details>
      {clock ? <div className="turn-meta">{clock}</div> : null}
    </div>
  )
}

export function MessageList({ messages, onToast }: Props) {
  const [preview, setPreview] = useState<string | null>(null)
  const [menu, setMenu] = useState<ImgMenu | null>(null)
  const turns = useMemo(() => groupTurns(messages), [messages])

  const copyImage = useCallback(
    async (src: string) => {
      setMenu(null)
      try {
        await copyImageToClipboard(src)
        onToast?.('已复制图片')
      } catch (e) {
        onToast?.(e instanceof Error ? e.message : String(e), true)
      }
    },
    [onToast],
  )

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const openMenu = (e: ReactMouseEvent, src: string) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, src })
  }

  const userIndexByTurn = useMemo(() => {
    const map = new Map<number, number>()
    let n = 0
    turns.forEach((turn, ti) => {
      if (turn.type === 'user') {
        map.set(ti, n)
        n += 1
      }
    })
    return map
  }, [turns])

  if (!messages.length) {
    return <div className="turn-empty">暂无可读消息预览</div>
  }

  return (
    <div className="messages" onClick={() => setMenu(null)}>
      {turns.map((turn, ti) => {
        if (turn.type === 'compact') {
          return (
            <CompactCard
              key={turn.block.historyIndex ?? `compact-${ti}`}
              m={turn.block}
              onToast={onToast}
            />
          )
        }

        if (turn.type === 'user') {
          const m = turn.block
          const clock = formatClock(m.timestamp)
          const userIdx = userIndexByTurn.get(ti) ?? 0
          return (
            <div
              key={m.historyIndex ?? `live-${ti}`}
              data-history-index={m.historyIndex}
              className="turn turn-user"
              data-user-turn={userIdx}
              id={`user-turn-${userIdx}`}
            >
              <div className="turn-user-bubble">
                <CopyBtn text={m.text || ''} onToast={onToast} className="is-user" />
                {m.images && m.images.length > 0 ? (
                  <ImageThumbs
                    images={m.images}
                    onPreview={setPreview}
                    onMenu={openMenu}
                  />
                ) : null}
                {m.files && m.files.length > 0 ? (
                  <div className="msg-files">
                    {m.files.map((f, fi) => (
                      <span key={fi} className="msg-file-chip" title={f.name}>
                        {f.kind === 'document' ? 'PDF' : '文件'} · {f.name}
                      </span>
                    ))}
                  </div>
                ) : null}
                {m.text ? <div className="msg-plain">{m.text}</div> : null}
              </div>
              {clock ? (
                <div className="turn-meta turn-meta-user">{clock}</div>
              ) : null}
            </div>
          )
        }

        const { steps } = turn
        const meta = turnMeta(steps)
        const replyText = steps
          .filter((s) => s.kind === 'assistant' && s.text)
          .map((s) => s.text)
          .join('\n\n')

        return (
          <div key={steps[0].historyIndex ?? `live-${ti}`} className="turn turn-assistant">
            {meta ? <div className="turn-meta">{meta}</div> : null}

            <div className="turn-rail">
              {steps.map((m, si) =>
                m.kind === 'work' ? (
                  <div
                    data-history-index={m.historyIndex}
                    key={m.historyIndex ?? `w-${si}`}
                    className="turn-step"
                  >
                    <WorkStep m={m} />
                  </div>
                ) : (
                  <div
                    data-history-index={m.historyIndex}
                    key={m.historyIndex ?? `a-${si}`}
                    className="turn-reply"
                  >
                    {si === steps.findIndex((s) => s.kind === 'assistant' && s.text) ? (
                      <CopyBtn text={replyText} onToast={onToast} />
                    ) : null}
                    {m.images && m.images.length > 0 ? (
                      <ImageThumbs
                        images={m.images}
                        onPreview={setPreview}
                        onMenu={openMenu}
                      />
                    ) : null}
                    {m.text ? <Markdown text={m.text} /> : null}
                  </div>
                ),
              )}
            </div>
          </div>
        )
      })}

      {menu ? (
        <div
          className="ctx-menu img-ctx"
          style={{
            top: Math.min(menu.y, window.innerHeight - 100),
            left: Math.min(menu.x, window.innerWidth - 180),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              setPreview(menu.src)
              setMenu(null)
            }}
          >
            放大查看
          </button>
          <button
            type="button"
            className="ctx-item"
            onClick={() => void copyImage(menu.src)}
          >
            复制图片
          </button>
        </div>
      ) : null}

      {preview ? (
        <ImageLightbox
          src={preview}
          onClose={() => setPreview(null)}
          onCopy={(src) => void copyImage(src)}
        />
      ) : null}
    </div>
  )
}
