import { approvalPreview } from './approvalPreview.js'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createInterface } from 'node:readline'
import { enrichedEnv, resolveClaudeBin, sessionCliProcesses } from './claudeCli.js'
import { dirsFromFiles, focusExistingTerminal } from './launch.js'
import { randomUUID } from 'node:crypto'
import { findTranscriptPath, getSessionMessages } from './sessions.js'
import { listWorkspaces } from './workspaces.js'

const IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])
const MAX_ATTACH_BYTES = 20 * 1024 * 1024
const MAX_ATTACH_COUNT = 16

function safeFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\-()+ ]+/g, '_')
  return base.slice(0, 180) || 'file'
}

function normalizeAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = safeFileName(raw.name)
  const data = String(raw.data || '').replace(/\s/g, '')
  if (!data) return null
  const bytes = Buffer.byteLength(data, 'base64')
  if (bytes <= 0 || bytes > MAX_ATTACH_BYTES) return null
  let mime = String(raw.mime || '').toLowerCase().split(';')[0].trim()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  let kind = String(raw.kind || '').toLowerCase()
  if (kind !== 'image' && kind !== 'document' && kind !== 'file') {
    if (IMAGE_MIME.has(mime)) kind = 'image'
    else if (mime === 'application/pdf') kind = 'document'
    else kind = 'file'
  }
  if (kind === 'image' && !IMAGE_MIME.has(mime)) mime = 'image/png'
  if (kind === 'document') mime = 'application/pdf'
  if (kind === 'file' && !mime) mime = 'application/octet-stream'
  return { name, mime, kind, data, bytes }
}

async function buildUserContent(prompt, attachments, cwd, sessionId) {
  const text = String(prompt || '').trim()
  const files = []
  const content = []
  const notes = []

  for (const att of attachments) {
    if (att.kind === 'image') {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: att.mime, data: att.data },
      })
      continue
    }
    if (att.kind === 'document') {
      content.push({
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: att.data,
        },
      })
      continue
    }
    // Other files: stage on disk so Claude Code can Read them (same as CLI drop).
    const dir = path.join(cwd, '.cc-desk-uploads', sessionId)
    await mkdir(dir, { recursive: true })
    let dest = path.join(dir, att.name)
    if (fs.existsSync(dest)) {
      const stem = path.parse(att.name).name
      const ext = path.parse(att.name).ext
      dest = path.join(dir, `${stem}-${Date.now()}${ext}`)
    }
    await writeFile(dest, Buffer.from(att.data, 'base64'))
    files.push(dest)
    notes.push(dest)
  }

  let body = text
  if (notes.length) {
    const listing = notes.map((p) => `- ${p}`).join('\n')
    const hint =
      '用户附带了以下本地文件（可用 Read 工具查看）：\n' + listing
    body = body ? `${body}\n\n${hint}` : hint
  }
  if (body) content.unshift({ type: 'text', text: body })
  if (!content.length) throw new Error('请提供消息或附件')
  return { content, files }
}

const active = new Map()
const workers = new Map()
const IDLE_MS = 10 * 60 * 1000

/** Send a control_request to a running CLI and wait for its control_response. */
function sendControl(child, request, pendingControls, timeoutMs = 8000) {
  const request_id = randomUUID()
  const label = request?.subtype || 'control'
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingControls.delete(request_id)
      reject(new Error(`控制请求超时：${label}`))
    }, timeoutMs)
    pendingControls.set(request_id, {
      resolve(value) { clearTimeout(timer); resolve(value) },
      reject(err) { clearTimeout(timer); reject(err) },
    })
    try {
      child.stdin.write(JSON.stringify({
        type: 'control_request',
        request_id,
        request,
      }) + '\n')
    } catch (err) {
      clearTimeout(timer)
      pendingControls.delete(request_id)
      reject(err)
    }
  })
}

function startWorker(id, signature, bin, args, cwd, { permissionMode = null, model = null } = {}) {
  const child = spawn(bin, args, { cwd, env: enrichedEnv(), stdio: 'pipe' })
  let idleTimer
  let killTimer
  let stderr = ''
  let onExit
  const closed = new Promise(resolve => { onExit = resolve })
  const worker = {
    signature,
    permissionMode,
    model: model || null,
    // Fresh / --resume workers may ignore launch flags until synced.
    permissionSynced: false,
    modelSynced: false,
    initialized: false,
    parked: false,
    child, closed, onLine: null, onFailure: null,
    wake() {
      worker.parked = false
      clearTimeout(idleTimer)
    },
    park() {
      worker.onLine = null
      worker.onFailure = null
      worker.parked = true
      stderr = ''
      idleTimer = setTimeout(() => worker.stop(true), IDLE_MS)
      idleTimer.unref()
    },
    stop(graceful = false) {
      clearTimeout(idleTimer)
      worker.parked = false
      if (!killTimer && child.exitCode === null && child.signalCode === null) {
        if (graceful) child.stdin.end()
        else child.kill('SIGTERM')
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000)
        killTimer.unref()
      }
      return closed
    },
    get stopping() { return Boolean(killTimer) || !child.stdin.writable || child.exitCode !== null || child.signalCode !== null },
  }
  workers.set(id, worker)
  child.stderr.setEncoding('utf8').on('data', part => { stderr = (stderr + part).slice(-2048) })
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => worker.onLine?.(line))
  const fail = err => {
    // Idle reuse window: ignore pipe noise; close handler drops a dead child.
    if (worker.parked) return
    worker.onFailure?.(err)
    worker.stop()
  }
  child.once('error', fail)
  child.stdin.on('error', fail)
  child.once('close', () => {
    clearTimeout(idleTimer)
    clearTimeout(killTimer)
    if (workers.get(id) === worker) workers.delete(id)
    // Only fail an in-flight turn; parked idle workers are allowed to exit.
    if (!worker.parked) {
      worker.onFailure?.(new Error(stderr.trim() || 'Claude Code 进程已退出'))
    }
    onExit()
  })
  return worker
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

/** Match Claude Code / SDK practice: result.result often repeats assistant text. */
function normalizeReplyText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function looksFlattenedDump(text) {
  const t = String(text || '')
  if (t.length < 120) return false
  const nl = (t.match(/\n/g) || []).length
  return nl < Math.max(2, Math.floor(t.length / 280))
}

function sameReplyText(a, b) {
  const na = normalizeReplyText(a)
  const nb = normalizeReplyText(b)
  if (!na || !nb) return false
  if (na === nb || na.includes(nb) || nb.includes(na)) return true
  return false
}

/**
 * Translate Claude Code stream-json like the Agent SDK / interactive CLI:
 * - Show stream deltas + assistant text blocks (keyed by message.id)
 * - Treat result as a turn envelope; only use result.result when no assistant
 *   text was ever shown (same rule as common stream-json parsers)
 */
function eventTranslator(send) {
  const streams = new Map()
  let sequence = 0
  let hasText = false
  /** Last visible main-scope assistant text (for result dedupe). */
  let lastAssistantText = ''
  /** Active main text bubble key — stable per Claude message.id. */
  let mainTextKey = 'main:reply'
  let result
  return {
    read(msg) {
      const scope = msg.parent_tool_use_id || 'main'
      if (msg.type === 'system' && msg.subtype === 'init' && scope === 'main') {
        send({ type: 'status', text: '正在等待模型回复…' })
      }
      if (msg.type === 'system' && msg.subtype === 'api_retry') {
        const limited = msg.error_status === 429 || msg.error === 'rate_limit'
        const reason = limited ? '模型服务限流' : '模型请求暂时失败'
        const attempt = Number.isInteger(msg.attempt) ? `（第 ${msg.attempt} 次）` : ''
        send({ type: 'status', text: `${reason}，正在重试${attempt}…` })
      }
      const event = msg.event
      if (msg.type === 'stream_event') {
        if (event?.type === 'message_start') {
          const mid = event.message?.id
          streams.set(scope, { id: mid, blocks: new Map() })
          // Official SDK: content blocks in one assistant message share message.id.
          if (scope === 'main' && mid) mainTextKey = 'main:reply:' + mid
        }
        const stream = streams.get(scope)
        if (!stream) return
        const block = event.content_block
        const delta = event.delta
        const kind = block?.type || delta?.type?.replace(/_delta$/, '')
        if (kind !== 'thinking' && kind !== 'text') return
        const piece = block?.[kind] ?? delta?.[kind]
        if (typeof piece !== 'string') return
        const key =
          kind === 'text' && scope === 'main'
            ? mainTextKey
            : scope + ':' + stream.id + ':' + event.index
        stream.blocks.set(event.index, { key, kind })
        if (piece) {
          if (kind === 'text' && scope === 'main') {
            hasText = true
            lastAssistantText = (lastAssistantText || '') + piece
          }
          send({ type: kind === 'thinking' ? 'thinkingDelta' : 'delta', key, text: piece })
        }
      }
      if (msg.type === 'assistant') {
        const stream = streams.get(scope)
        const mid = msg.message?.id
        if (scope === 'main' && mid) mainTextKey = 'main:reply:' + mid
        for (const block of (msg.message?.content || [])) {
          if (block.type === 'text' || block.type === 'thinking') {
            // CLI can send one finalized block at a time, without its stream index.
            const match = stream?.id === mid
              ? [...stream.blocks].find(([, item]) => item.kind === block.type)
              : undefined
            if (match) stream.blocks.delete(match[0])
            const text = block[block.type]
            if (text) {
              if (block.type === 'text' && scope === 'main') {
                hasText = true
                lastAssistantText = text
                send({ type: 'text', key: mainTextKey, text })
              } else {
                send({
                  type: block.type,
                  key: match?.[1].key || 'complete:' + sequence++,
                  text,
                })
              }
            }
          }
          if (block.type === 'tool_use') {
            const input = block.input || {}
            const summary = String(input.description || input.command || input.file_path || input.pattern || '')
            send({ type: 'tool', key: block.id, name: block.name, summary })
          }
        }
      }
      if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type !== 'tool_result') continue
          const text = Array.isArray(block.content)
            ? block.content.map(part => part.text || '').join('\n')
            : String(block.content || '')
          send({ type: 'toolResult', key: block.tool_use_id, text })
        }
      }
      if (msg.type === 'result' && scope === 'main') {
        result = msg
        // Same as Agent SDK / stream-json parsers: result is the turn envelope.
        // result.result repeats the assistant text — only use it as fallback when
        // no assistant/stream text was shown (e.g. plain --print).
        if (msg.is_error || !msg.result) return
        if (hasText) return
        if (sameReplyText(msg.result, lastAssistantText)) return
        if (looksFlattenedDump(msg.result)) return
        hasText = true
        lastAssistantText = msg.result
        send({ type: 'text', key: mainTextKey, text: msg.result })
      }
    },
    finish(code, stderr) {
      if (!result || result.is_error || result.subtype !== 'success' || code !== 0) {
        throw new Error(result?.result || result?.errors?.join('\n') || stderr.trim() || 'Claude Code 未完成本轮回复')
      }
    },
  }
}

function fromPanel(req) {
  // The Vite development proxy rewrites Host to the API port.
  const host = req.get('host') || ''
  const origin = req.get('origin')
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/
  return local.test(host) && (!origin || origin === 'http://' + host ||
      /^http:\/\/(localhost|127\.0\.0\.1):5173$/.test(origin))
}

// Reserve the session while an idle panel CLI hands its transcript to Terminal.
const openingTerminal = new Set()
const checkingTerminal = new Set()

export function reserveTerminal(sessionId) {
  if (active.has(sessionId) || checkingTerminal.has(sessionId) || openingTerminal.has(sessionId)) return false
  openingTerminal.add(sessionId)
  return true
}

export function finishTerminalLaunch(sessionId) {
  openingTerminal.delete(sessionId)
}

/** Panel-owned Claude -p workers (running or idle within the reuse window). */
export function listPanelWorkers() {
  const out = []
  for (const [sessionId, worker] of workers) {
    const pid = worker?.child?.pid
    if (!pid || worker.stopping) continue
    out.push({
      pid,
      kind: 'print',
      status: active.has(sessionId) ? 'running' : 'idle',
      name: 'cc-desk panel',
      cwd: null,
      sessionId,
      source: 'panel',
    })
  }
  return out
}

/** Stop the panel's parked -p worker so Terminal can take over the same session. */
export async function releaseIdleWorker(sessionId) {
  const worker = workers.get(sessionId)
  if (worker) {
    // Hard stop: stdin.end() can hang while the CLI is idle after /compact.
    await Promise.race([
      worker.stop(false),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ])
    if (workers.get(sessionId) === worker) {
      try {
        worker.child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      await Promise.race([
        worker.closed,
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ])
    }
  }
  // Clear any leftover non-interactive CLIs still attached to this session.
  for (let i = 0; i < 12; i++) {
    const { matches } = await sessionCliProcesses(sessionId)
    const prints = matches.filter((p) => p.kind === 'print' && p.pid)
    if (!prints.length) return
    for (const p of prints) {
      try {
        process.kill(p.pid, i < 8 ? 'SIGTERM' : 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

// Keep each turn independent of its HTTP subscribers. Completed streams remain
// replayable briefly so a disconnect racing the final event can still recover.
const runs = new Map()

function subscribe(run, res, offset = 0) {
  res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
  res.flushHeaders()
  for (let i = offset; i < run.lines.length; i++) res.write(run.lines[i])
  if (run.finished) return res.end()
  run.clients.add(res)
  res.once('close', () => run.clients.delete(res))
}

export function hasActiveTurns() {
  return active.size > 0
}

export function listChatRuns(req, res) {
  if (!fromPanel(req)) return res.sendStatus(403)
  res.set('Cache-Control', 'no-store').json([...active.values()].map(run => run.meta))
}

export function watchChatRun(req, res) {
  if (!fromPanel(req)) return res.sendStatus(403)
  const run = runs.get(req.params.id)
  if (!run) return res.sendStatus(404)
  const offset = Number(req.query.offset || 0)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > run.lines.length) return res.sendStatus(400)
  subscribe(run, res, offset)
}

export function cancelChatRun(req, res) {
  if (!fromPanel(req) || !req.is('application/json')) return res.sendStatus(403)
  const run = runs.get(req.params.id)
  if (!run) return res.sendStatus(404)
  if (!run.finished) run.cancel()
  res.json({ ok: true })
}

export function decidePermission(req, res) {
  if (!fromPanel(req) || !req.is('application/json')) return res.sendStatus(403)
  const { sessionId, requestId, allow } = req.body || {}
  if (typeof allow !== 'boolean') return res.sendStatus(400)
  const pending = active.get(sessionId)?.pending
  const answer = pending?.get(requestId)
  if (!answer) return res.status(409).json({ error: '该确认请求已结束' })
  pending.delete(requestId)
  answer(allow)
  res.json({ ok: true })
}

export async function focusSessionTerminal(req, res) {
  if (!fromPanel(req) || !req.is('application/json')) return res.sendStatus(403)
  if (!uuid.test(req.params.id)) return res.sendStatus(400)
  try {
    const { tty } = await sessionCliProcesses(req.params.id)
    if (!tty) return res.json({ active: false })
    if (!await focusExistingTerminal(tty)) {
      return res.status(409).json({ error: 'Claude 正在其他终端运行，请切换到对应窗口。' })
    }
    res.json({ active: true })
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) })
  }
}

export async function streamChat(req, res) {
  const {
    sessionId,
    prompt = '',
    model,
    cwd,
    resume,
    addDirs = [],
    workspaceId,
    attachments = [],
    permissionMode = 'default',
    effort = null,
  } = req.body || {}
  if (!fromPanel(req)) return res.sendStatus(403)
  const promptText = typeof prompt === 'string' ? prompt : ''
  const rawAttachments = Array.isArray(attachments) ? attachments : []
  // Interactive Claude Code cycle: default → acceptEdits → auto → plan
  const ALLOWED_PERMISSION = new Set([
    'default',
    'acceptEdits',
    'auto',
    'plan',
    'manual', // CLI alias for default
  ])
  let perm = String(permissionMode || 'default').trim()
  if (perm === 'manual') perm = 'default'
  // Legacy CC Desk values → safest interactive mode
  if (perm === 'dontAsk' || perm === 'bypassPermissions') perm = 'default'
  if (!ALLOWED_PERMISSION.has(perm)) {
    return res.status(400).json({ error: '无效的权限模式' })
  }
  const ALLOWED_EFFORT = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
  let effortLevel = effort == null || effort === '' ? null : String(effort).trim().toLowerCase()
  if (effortLevel === 'extra' || effortLevel === 'extra-high' || effortLevel === 'extra_high') {
    effortLevel = 'xhigh'
  }
  if (effortLevel && !ALLOWED_EFFORT.has(effortLevel)) {
    return res.status(400).json({ error: '无效的思考强度' })
  }
  if (rawAttachments.length > MAX_ATTACH_COUNT) {
    return res.status(400).json({ error: `一次最多附带 ${MAX_ATTACH_COUNT} 个文件` })
  }
  const normalized = rawAttachments.map(normalizeAttachment).filter(Boolean)
  if (normalized.length !== rawAttachments.length) {
    return res.status(400).json({ error: '附件无效或超过 20MB 限制' })
  }
  if (!req.is('application/json') || !uuid.test(sessionId) ||
      (!promptText.trim() && !normalized.length) ||
      typeof cwd !== 'string' || !path.isAbsolute(cwd) ||
      !Array.isArray(addDirs) || !addDirs.every(d => typeof d === 'string' && path.isAbsolute(d))) {
    return res.status(400).json({ error: '请提供消息或附件，以及有效的项目目录' })
  }
  if (model != null && (typeof model !== 'string' || model.startsWith('-') || /[\s\x00-\x1f]/.test(model))) {
    return res.status(400).json({ error: '无效的模型 ID' })
  }
  if (openingTerminal.has(sessionId)) return res.status(409).json({ error: '正在打开该会话的终端' })
  if (checkingTerminal.has(sessionId) || active.has(sessionId)) return res.status(409).json({ error: '当前会话正在生成回复' })
  const id = req.body.runId || randomUUID()
  if (!uuid.test(id) || runs.has(id)) return res.status(409).json({ error: '无效或重复的轮次' })
  // Hold the same session against launches and concurrent sends while probing.
  checkingTerminal.add(sessionId)
  try {
    const { tty } = await sessionCliProcesses(sessionId)
    if (tty) {
      return res.status(409).json({ code: 'terminal_active', error: '该会话正在终端中使用。退出终端里的 Claude 后即可继续发送。' })
    }
  } catch (err) {
    return res.status(503).json({ error: '无法检查会话的终端状态：' + err.message })
  } finally {
    checkingTerminal.delete(sessionId)
  }
  let worker
  let cancelled = false
  const pending = new Map()
  const run = {
    meta: { id, sessionId, cwd, prompt: promptText.slice(0, 120), started: Date.now() },
    pending, lines: [], clients: new Set(), finished: false,
    cancel() { cancelled = true; pending.clear(); worker?.stop() },
  }
  runs.set(id, run)
  active.set(sessionId, run)
  const send = event => {
    const line = JSON.stringify(event) + '\n'
    run.lines.push(line)
    for (const client of run.clients) client.write(line)
  }
  subscribe(run, res)
  try {
    const history = resume ? (await getSessionMessages(sessionId))?.messages || [] : []
    send({ type: 'initial', messages: [...history, {
      kind: 'user', role: 'user', text: promptText,
      images: normalized.filter(a => a.kind === 'image').map(a => `data:${a.mime};base64,${a.data}`),
      files: normalized.filter(a => a.kind !== 'image').map(({ name, kind }) => ({ name, kind })),
    }] })
    if (!(await stat(cwd)).isDirectory()) throw new Error('项目目录不可用')
    const ws = workspaceId && (await listWorkspaces()).find(w => w.id === workspaceId)
    const dirs = new Set([...addDirs, ...(ws?.addDirs || []), ...dirsFromFiles(ws?.files)])
    // Keep permission-mode and model out of the reuse signature so mid-session
    // switches hot-update via control_request instead of killing the idle worker.
    const modelId = typeof model === 'string' && model.trim() ? model.trim() : null
    const argsCore = ['-p', '--verbose', '--output-format', 'stream-json', '--include-partial-messages',
      '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio']
    if (effortLevel) argsCore.push('--effort', effortLevel)
    for (const dir of dirs) if (dir !== cwd) argsCore.push('--add-dir', dir)
    const { content } = await buildUserContent(promptText, normalized, cwd, sessionId)
    // Provider changes written by the settings panel must apply on the next turn.
    const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
    const settings = await stat(path.join(configDir, 'settings.json')).catch(() => null)
    const signature = JSON.stringify([cwd, argsCore, settings?.mtimeMs])
    const launchArgs = () => {
      const args = [...argsCore, '--permission-mode', perm]
      if (modelId) args.push('--model', modelId)
      return args
    }
    const spawnFresh = async () => {
      send({ type: 'status', text: '正在启动 Claude CLI…' })
      const existing = await findTranscriptPath(sessionId)
      if (resume && !existing) throw new Error('找不到要继续的会话记录')
      const bin = await resolveClaudeBin()
      if (!bin) throw new Error('找不到 Claude Code CLI，请检查本地安装')
      if (cancelled) throw new Error('已停止生成')
      const args = launchArgs()
      args.push(existing ? '--resume' : '--session-id', sessionId)
      return startWorker(sessionId, signature, bin, args, cwd, {
        permissionMode: perm,
        model: modelId,
      })
    }
    let cached = workers.get(sessionId)
    if (cached && (cached.stopping || cached.signature !== signature)) {
      await cached.stop(true)
      cached = null
    }
    if (cached) {
      send({ type: 'status', text: '正在等待模型回复…' })
    } else {
      cached = await spawnFresh()
    }
    if (cancelled) throw new Error('已停止生成')
    worker = cached
    worker.wake()
    const pendingControls = new Map()
    const translator = eventTranslator(send)
    const bindWorker = (activeWorker) => {
      const child = activeWorker.child
      return new Promise((resolve, reject) => {
        activeWorker.onFailure = reject
        activeWorker.onLine = line => {
          if (!line.trim()) return
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'control_response') {
              const rid = msg.response?.request_id || msg.request_id
              const waiter = rid && pendingControls.get(rid)
              if (waiter) {
                pendingControls.delete(rid)
                if (msg.response?.subtype === 'error') {
                  waiter.reject(new Error(msg.response.error || '控制请求失败'))
                } else {
                  waiter.resolve(msg.response)
                }
              }
              return
            }
            const id = msg.request_id
            if (msg.type === 'control_request') {
              const reply = response => child.stdin.write(JSON.stringify({
                type: 'control_response', response: { request_id: id, ...response },
              }) + '\n')
              if (msg.request.subtype !== 'can_use_tool') {
                reply({ subtype: 'error', error: 'Unsupported control request' })
                return
              }
              const { tool_name: name, input } = msg.request
              pending.set(id, allow => {
                const response = allow ? { behavior: 'allow', updatedInput: input }
                  : { behavior: 'deny', message: '用户拒绝了本次工具调用' }
                reply({ subtype: 'success', response })
                send({ type: 'permissionClosed', id })
              })
              void approvalPreview(name, input, cwd).catch(() => null).then(preview => {
                if (pending.has(id) && !cancelled && !run.finished) {
                  send({ type: 'permission', id, name, input, preview })
                }
              })
            } else if (msg.type === 'control_cancel_request') {
              pending.delete(id)
              send({ type: 'permissionClosed', id })
            } else {
              translator.read(msg)
              if (msg.type === 'result' && !msg.parent_tool_use_id) {
                translator.finish(0, '')
                // Result often races the process close/EPIPE. Drop failure
                // handlers before resolve so park() can keep the worker.
                activeWorker.onFailure = null
                activeWorker.parked = true
                resolve()
              }
            }
          } catch (err) {
            reject(err)
          }
        }
      })
    }
    let turnDone = bindWorker(worker)
    /** Keep the -p process open across turns (Agent SDK handshake). */
    const ensureInitialized = async () => {
      if (worker.initialized) return
      try {
        await sendControl(worker.child, { subtype: 'initialize' }, pendingControls, 8000)
      } catch {
        // Older CLIs may not require initialize; continue with launch flags.
      }
      worker.initialized = true
    }
    const restartWorker = async () => {
      turnDone.catch(() => {})
      await worker.stop(true)
      if (cancelled) throw new Error('已停止生成')
      worker = await spawnFresh()
      worker.wake()
      turnDone = bindWorker(worker)
      worker.permissionMode = perm
      worker.permissionSynced = true
      worker.model = modelId
      worker.modelSynced = true
      worker.initialized = false
      await ensureInitialized()
    }
    await ensureInitialized()
    /** When Auto is unavailable on this CLI/account, fall back to Accept edits. */
    const applyPermissionMode = async (mode, timeoutMs) => {
      try {
        await sendControl(worker.child, { subtype: 'set_permission_mode', mode }, pendingControls, timeoutMs)
        worker.permissionMode = mode
        worker.permissionSynced = true
        return mode
      } catch (err) {
        const msg = String(err?.message || err)
        if (mode === 'auto' && /unavailable|invalid|not.?supported|auto/i.test(msg)) {
          await sendControl(
            worker.child,
            { subtype: 'set_permission_mode', mode: 'acceptEdits' },
            pendingControls,
            timeoutMs,
          )
          worker.permissionMode = 'acceptEdits'
          worker.permissionSynced = true
          return 'acceptEdits'
        }
        throw err
      }
    }
    // Sync permission mode without tearing down the idle CLI.
    const notePermissionFallback = (requested, applied) => {
      if (requested === 'auto' && applied === 'acceptEdits') {
        send({
          type: 'status',
          text: '当前环境不支持 Auto，已回退到 Accept edits（文件编辑会自动放行）',
        })
      }
    }
    if (worker.permissionMode !== perm) {
      try {
        const applied = await applyPermissionMode(perm, 5000)
        notePermissionFallback(perm, applied)
        perm = applied
      } catch {
        if (perm === 'auto') {
          perm = 'acceptEdits'
          notePermissionFallback('auto', 'acceptEdits')
        }
        await restartWorker()
      }
    } else if (!worker.permissionSynced) {
      try {
        const applied = await applyPermissionMode(perm, 2000)
        notePermissionFallback(perm, applied)
        perm = applied
      } catch {
        /* launch --permission-mode is the fallback */
        worker.permissionSynced = true
      }
    }
    // Sync model on the same connection via set_model (Agent SDK / stream-json).
    if (worker.model !== modelId) {
      try {
        await sendControl(
          worker.child,
          { subtype: 'set_model', model: modelId || undefined },
          pendingControls,
          5000,
        )
        worker.model = modelId
        worker.modelSynced = true
      } catch {
        await restartWorker()
      }
    } else if (!worker.modelSynced) {
      try {
        await sendControl(
          worker.child,
          { subtype: 'set_model', model: modelId || undefined },
          pendingControls,
          2000,
        )
      } catch {
        /* launch --model is the fallback */
      }
      worker.modelSynced = true
    }
    if (cancelled) throw new Error('已停止生成')
    worker.child.stdin.write(JSON.stringify({ type: 'user', session_id: sessionId,
      parent_tool_use_id: null, message: { role: 'user', content } }) + '\n')
    await turnDone
    if (cancelled) throw new Error('已停止生成')
    worker.park()
    worker = null
    send({ type: 'done' })
  } catch (err) {
    if (worker) await worker.stop()
    send({ type: 'error', error: cancelled ? '已停止生成' : String(err.message || err) })
  } finally {
    run.finished = true
    pending.clear()
    active.delete(sessionId)
    for (const client of run.clients) client.end()
    run.clients.clear()
    setTimeout(() => runs.delete(id), 60000).unref()
  }
}
