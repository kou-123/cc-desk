type Props = {
  title: string
  body: string
  /** Optional highlighted target name (session / project / provider). */
  subject?: string
  confirmLabel?: string
  cancelLabel?: string
  secondaryLabel?: string
  danger?: boolean
  busy?: boolean
  onCancel: () => void
  onConfirm: () => void
  onSecondary?: () => void
}

function parseBody(body: string, subject?: string) {
  const lines = body.split('\n').map((l) => l.trimEnd())
  let subjectLine = subject?.trim() || ''
  const rest: string[] = []
  let irreversible = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!subjectLine && /^「.+」$/.test(trimmed)) {
      subjectLine = trimmed.replace(/^「|」$/g, '')
      continue
    }
    if (trimmed === '不可恢复。' || trimmed === '不可恢复') {
      irreversible = true
      continue
    }
    rest.push(trimmed)
  }
  return { subjectLine, detailLines: rest, irreversible }
}

function WarningGlyph() {
  return (
    <svg
      className="confirm-glyph"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
    >
      <path
        d="M12 8.5v5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="12" cy="16.75" r="1.15" fill="currentColor" />
      <path
        d="M10.05 3.9 2.35 17.4c-.72 1.25.18 2.8 1.62 2.8h16.06c1.44 0 2.34-1.55 1.62-2.8L13.95 3.9c-.72-1.25-2.52-1.25-3.24 0Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function ConfirmDialog({
  title,
  body,
  subject,
  confirmLabel = '删除',
  cancelLabel = '取消',
  secondaryLabel,
  danger = true,
  busy,
  onCancel,
  onConfirm,
  onSecondary,
}: Props) {
  const { subjectLine, detailLines, irreversible } = parseBody(body, subject)

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={onCancel}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel()
      }}
    >
      <div
        className={`modal confirm-modal${danger ? ' is-danger' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-top">
          <div
            className={`confirm-icon${danger ? ' is-danger' : ' is-info'}`}
            aria-hidden
          >
            {danger ? (
              <WarningGlyph />
            ) : (
              <span className="confirm-icon-dot" />
            )}
          </div>
          <div className="confirm-copy">
            <h2 id="confirm-title">{title}</h2>
            {subjectLine ? (
              <div className="confirm-subject" title={subjectLine}>
                {subjectLine}
              </div>
            ) : null}
            {detailLines.length ? (
              <div className="confirm-detail">
                {detailLines.map((line, i) => (
                  <p key={i}>{line}</p>
                ))}
              </div>
            ) : null}
            {irreversible ? (
              <div className="confirm-irreversible">不可恢复</div>
            ) : null}
          </div>
        </div>
        <div className="confirm-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          {secondaryLabel && onSecondary ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={onSecondary}
            >
              {secondaryLabel}
            </button>
          ) : null}
          <button
            type="button"
            className={`btn ${danger ? 'danger-solid' : 'primary'}`}
            disabled={busy}
            onClick={onConfirm}
            autoFocus
          >
            {busy ? '处理中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
