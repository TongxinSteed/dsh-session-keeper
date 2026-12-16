/**
 * dsh-session-keeper — Host 半侧。
 *
 * 职责：
 *  - 预演：定位会话的存储目录、投影缓存、对话文件夹，并列出大小；
 *  - 删除：优先移入回收站，可恢复、可永久删除；
 *  - 回收站：按保留期与容量上限自动清理；
 *  - 不注册任何模型可见工具，不注入提示，不产生 token。
 */
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

export const inject = ['sessionPersistence', 'workspaceRegistry', 'webServer']

/** 与客户端半侧共享的 HTTP 前缀。 */
const BASE = '/api/session-keeper'
const ROUTES = {
  preview: `${BASE}/preview`,
  delete: `${BASE}/delete`,
  trash: `${BASE}/trash`,
  restore: `${BASE}/restore`,
  purge: `${BASE}/purge`,
  empty: `${BASE}/empty`,
  settings: `${BASE}/settings`,
  workspaces: `${BASE}/workspaces`,
  workspaceMove: `${BASE}/workspace-move`,
}

/** DSH 数据目录：DSH_HOME 优先，`~/.dsh` 兜底。 */
function dshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

function normalize(path) {
  return resolve(path).toLowerCase()
}

function isInside(parent, child) {
  const p = normalize(parent)
  const c = normalize(child)
  const prefix = p.endsWith(sep) ? p : p + sep
  return c !== p && c.startsWith(prefix)
}

/** 把 cwd 编码成 DSH 的项目目录名（与官方 projectKey 一致）。 */
function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

const ZSTD_MAGIC = 0xFD2FB528

/** 扫描拼接的 zstd 帧，返回完整帧范围。 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('bad zstd frame magic')
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** 改写会话日志第一帧里的 header.cwd，其余帧原样保留。 */
function rewriteHeaderCwd(file, oldCwd, newCwd) {
  if (file.endsWith('.jsonl')) {
    const text = readFileSync(file, 'utf8')
    const lines = text.split('\n')
    const header = JSON.parse(lines[0])
    if (normalize(header.cwd ?? '') !== normalize(oldCwd)) return false
    header.cwd = newCwd
    lines[0] = JSON.stringify(header)
    writeFileSync(file, lines.join('\n'), 'utf8')
    return true
  }
  const buffer = readFileSync(file)
  const { frames, tornStart } = scanFrames(buffer)
  if (frames.length === 0) throw new Error(`empty session log: ${file}`)
  const headerText = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8')
  const header = JSON.parse(headerText.trim())
  if (normalize(header.cwd ?? '') !== normalize(oldCwd)) return false
  header.cwd = newCwd
  const newHeaderFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
  const rest =
    tornStart === undefined
      ? buffer.subarray(frames[0].end)
      : buffer.subarray(frames[0].end, tornStart)
  const output = Buffer.concat([newHeaderFrame, rest])
  const temp = `${file}.keeper-tmp`
  writeFileSync(temp, output)
  renameSync(temp, file)
  return true
}

async function pathSize(target) {
  try {
    const info = await stat(target)
    if (info.isFile()) return info.size
    if (!info.isDirectory()) return 0
    let total = 0
    for (const entry of await readdir(target, { withFileTypes: true })) {
      total += await pathSize(join(target, entry.name))
    }
    return total
  } catch {
    return 0
  }
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 同盘 rename；跨盘复制后删除。 */
async function movePath(source, target) {
  await mkdir(dirname(target), { recursive: true })
  try {
    await rename(source, target)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  await cp(source, target, { recursive: true })
  await rm(source, { recursive: true, force: true })
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function readJsonBody(request, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function isLoopbackHost(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '::1'
}

function isLoopbackAddress(address) {
  const value = String(address ?? '').toLowerCase()
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
}

/** 只接受本机回环、同源、且带自定义头的请求。 */
function trustedRequest(request) {
  const header = (name) => request?.headers?.[name]
  if (header('x-session-keeper') !== '1') return false
  if (!isLoopbackHost(header('host') ?? '')) return false
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) return false
  const site = header('sec-fetch-site')
  if (site !== undefined && site !== 'same-origin') return false
  const origin = header('origin')
  if (origin === undefined || origin === '') return true
  try {
    const url = new URL(origin)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      isLoopbackHost(url.hostname) &&
      url.host === header('host')
    )
  } catch {
    return false
  }
}

export function apply(ctx, config) {
  const defaults = {
    dataRoot: join(dshHome(), 'dsh-plugins', 'session-keeper'),
    retentionDays: 30,
    maxBytes: 10 * 1024 * 1024 * 1024,
    folderName: '{title}',
    folderRoot: '',
    debug: false,
  }
  const configuredRoot =
    config !== undefined && typeof config.dataRoot === 'string' && config.dataRoot.trim() !== ''
      ? resolve(config.dataRoot.trim())
      : defaults.dataRoot
  let fileSettings = {}
  try {
    fileSettings = JSON.parse(readFileSync(join(configuredRoot, 'settings.json'), 'utf8'))
  } catch {
    fileSettings = {}
  }
  const options = { ...defaults, ...(config ?? {}), ...fileSettings }

  let dataRoot = resolve(String(options.dataRoot))
  let trashRoot = join(dataRoot, 'trash')
  let folderTemplate = String(options.folderName ?? '{title}')
  let folderRoot = String(options.folderRoot ?? '')
  let retentionDays = Math.max(0, Number(options.retentionDays) || 0)
  let maxBytes = Math.max(0, Number(options.maxBytes) || 0)

  function settingsFile() {
    return join(dataRoot, 'settings.json')
  }

  function currentSettings() {
    return {
      dataRoot,
      folderName: folderTemplate,
      folderRoot,
      retentionDays,
      maxBytes,
    }
  }

  function writeSettings() {
    try {
      mkdirSync(dataRoot, { recursive: true })
      writeFileSync(settingsFile(), `${JSON.stringify(currentSettings(), null, 2)}\n`, 'utf8')
    } catch (error) {
      log(`settings write failed: ${String(error)}`)
    }
  }

  const log = (message) => {
    if (options.debug === true) console.log(`[session-keeper] ${message}`)
  }

  /* ── 每对话文件夹：索引与命名 ─────────────────────────────────── */

  const indexFile = () => join(dataRoot, 'index.json')
  const ISOLATED = new Map()
  const FORGOTTEN = new Set()
  const RENAME_TIMERS = new Map()

  function readIndex() {
    try {
      const parsed = JSON.parse(readFileSync(indexFile(), 'utf8'))
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  function writeIndex(entries) {
    try {
      mkdirSync(dirname(indexFile()), { recursive: true })
      writeFileSync(indexFile(), `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
    } catch (error) {
      log(`index write failed: ${String(error)}`)
    }
  }

  function folderEntry(sessionId) {
    const entry = readIndex()[sessionId]
    if (entry === null || typeof entry !== 'object') return undefined
    if (typeof entry.folder !== 'string' || entry.folder.length === 0) return undefined
    return entry
  }

  function rememberFolder(sessionId, workspacePath, folder) {
    const entries = readIndex()
    entries[sessionId] = { folder, workspacePath, at: Date.now() }
    writeIndex(entries)
  }

  function forgetFolder(sessionId) {
    const entries = readIndex()
    if (entries[sessionId] === undefined) return
    delete entries[sessionId]
    writeIndex(entries)
  }

  /** Windows 文件名安全化。 */
  function sanitizeName(text) {
    const cleaned = String(text ?? '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
    return cleaned.slice(0, 60).trim()
  }

  /** 按模板渲染文件夹名：{title} {date} {time} {id} {session}。 */
  function renderName(template, sessionId, title) {
    const now = new Date()
    const pad = (value) => String(value).padStart(2, '0')
    const values = {
      title: sanitizeName(title ?? ''),
      date: `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
      time: `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
      id: String(sessionId).replace(/^session-/, '').slice(0, 8),
      session: String(sessionId),
    }
    const rendered = String(template ?? '{title}').replace(
      /\{(title|date|time|id|session)\}/g,
      (_, key) => values[key] ?? '',
    )
    const name = sanitizeName(rendered)
    return name.length > 0 ? name : sanitizeName(values.id)
  }

  function titleOf(session) {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      if (service === undefined || typeof service.get !== 'function') return undefined
      const snapshot = service.get(session)
      const title = snapshot?.title
      return typeof title === 'string' && title.length > 0 ? title : undefined
    } catch {
      return undefined
    }
  }

  /** 日志里已经有回复，说明是旧会话，不再搬动。 */
  function hasConversation(session) {
    if (Number(session?.seq ?? 0) > 20) return true
    try {
      if (typeof session?.deriveMessages === 'function') {
        const messages = session.deriveMessages()
        if (Array.isArray(messages)) return messages.some((message) => message?.role === 'assistant')
      }
    } catch {}
    return false
  }

  async function folderExists(path) {
    try {
      const info = await stat(path)
      return info.isDirectory()
    } catch {
      return false
    }
  }

  /** 在 workspace 下建一个不冲突的文件夹。 */
  async function createFolder(workspacePath, base) {
    let candidate = join(workspacePath, base)
    for (let attempt = 2; attempt < 100; attempt += 1) {
      try {
        await mkdir(candidate)
        return candidate
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
      candidate = join(workspacePath, `${base}-${attempt}`)
    }
    throw new Error(`folder name ${JSON.stringify(base)} is taken`)
  }

  const delay = (ms) => new Promise((done) => setTimeout(done, ms))

  /** 把文件夹写成语义上的工作目录（不进对话记录，不产生可见提示）。 */
  async function commitDirectory(session, folder) {
    try {
      session.append('working-directory/change', { cwd: folder })
      return
    } catch (error) {
      log(`directory commit refused (${String(error)}); retrying`)
    }
    await delay(200)
    session.append('working-directory/change', { cwd: folder })
  }

  /** 为一个新会话建标题文件夹并切过去。 */
  async function isolate(session) {
    if (session === undefined || session === null) return
    let header
    try {
      header = session.header
    } catch {
      return
    }
    if (typeof header?.cwd !== 'string' || header.cwd.length === 0) return

    const sessionId = String(session.id)
    if (FORGOTTEN.has(sessionId)) return
    if (folderEntry(sessionId) !== undefined) return
    if (header.parentSession !== undefined || header.origin === 'subagent') return
    if (hasConversation(session)) return

    const registry = ctx.workspaceRegistry
    if (registry === undefined) return
    let workspaces
    try {
      workspaces = registry.list()
    } catch {
      return
    }
    const workspace = workspaces.find((entity) => normalize(entity.path) === normalize(header.cwd))
    if (workspace === undefined) return

    const title = titleOf(session)
    const base = renderName(folderTemplate, sessionId, title)
    const root = folderRoot !== '' ? folderRoot : workspace.path
    let folder
    try {
      await mkdir(root, { recursive: true })
      folder = await createFolder(root, base)
    } catch (error) {
      log(`create folder failed: ${String(error)}`)
      return
    }

    try {
      await commitDirectory(session, folder)
    } catch (error) {
      log(`commit directory failed: ${String(error)}`)
      try {
        await rm(folder, { recursive: true, force: true })
      } catch {}
      return
    }

    ISOLATED.set(sessionId, { folder, workspacePath: workspace.path })
    rememberFolder(sessionId, workspace.path, folder)
    try {
      const pending = workspace.attachSession(sessionId)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch {}
    log(`session ${sessionId} works in ${folder}`)
    if (title === undefined) scheduleRename(session)
  }

  function scheduleRename(session) {
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return
    if (folderEntry(sessionId) === undefined) return
    const pending = RENAME_TIMERS.get(sessionId)
    if (pending !== undefined) clearTimeout(pending)
    RENAME_TIMERS.set(
      sessionId,
      setTimeout(() => {
        RENAME_TIMERS.delete(sessionId)
        void renameSessionFolder(session).catch((error) => log(`rename failed: ${String(error)}`))
      }, 400),
    )
  }

  /** 标题落库后，把文件夹改名跟着走，并重新提交工作目录。 */
  async function renameSessionFolder(session) {
    const sessionId = String(session?.id ?? '')
    const entry = folderEntry(sessionId)
    if (entry === undefined) return
    const title = titleOf(session)
    if (title === undefined) return
    const base = renderName(folderTemplate, sessionId, title)
    if (base.length === 0) return
    if (normalize(basename(entry.folder)) === normalize(base)) return

    let moved
    try {
      moved = await moveFolder(dirname(entry.folder), entry.folder, base)
    } catch (error) {
      log(`folder rename deferred: ${String(error)}`)
      return
    }
    if (normalize(moved) === normalize(entry.folder)) return

    try {
      await commitDirectory(session, moved)
    } catch (error) {
      try {
        await rename(moved, entry.folder)
      } catch {}
      log(`rename reverted: ${String(error)}`)
      return
    }
    rememberFolder(sessionId, entry.workspacePath, moved)
    ISOLATED.set(sessionId, { folder: moved, workspacePath: entry.workspacePath })
    log(`session ${sessionId} folder renamed to ${basename(moved)}`)
  }

  /** 把 current 移到 workspace/base，重名时加后缀。 */
  async function moveFolder(workspacePath, current, base) {
    let candidate = join(workspacePath, base)
    for (let suffix = 2; suffix < 100; suffix += 1) {
      if (normalize(candidate) === normalize(current)) return current
      if (await folderExists(candidate)) {
        candidate = join(workspacePath, `${base}-${suffix}`)
        continue
      }
      try {
        await rename(current, candidate)
        return candidate
      } catch (error) {
        if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error
        await delay(200)
      }
    }
    throw new Error(`folder ${current} is in use`)
  }

  /* ── 附件（截图/上传）：引用计数 ───────────────────────────────── */

  const attachmentCache = new Map()

  /** 从会话事件里收集 image/file 附件引用。 */
  function collectAttachmentRefs(events) {
    const refs = new Map()
    const walk = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item)
        return
      }
      if (value === null || typeof value !== 'object') return
      if (
        (value.type === 'image' || value.type === 'file') &&
        value.attachment !== null &&
        typeof value.attachment === 'object' &&
        typeof value.attachment.attachmentId === 'string'
      ) {
        if (!refs.has(value.attachment.attachmentId)) {
          refs.set(value.attachment.attachmentId, { kind: value.type, ref: value.attachment })
        }
        return
      }
      for (const key of Object.keys(value)) walk(value[key])
    }
    for (const event of events) walk(event)
    return refs
  }

  /** 读取一个会话引用的附件 id 集合，按 revision 缓存。 */
  async function attachmentIdsOfSession(sessionId, snapshot) {
    const revision = String(snapshot?.revision ?? '')
    const cached = attachmentCache.get(sessionId)
    if (cached !== undefined && cached.revision === revision) return cached.ids
    const handle = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const { events } = await handle.read()
      const ids = new Set(collectAttachmentRefs(events).keys())
      attachmentCache.set(sessionId, { revision, ids })
      return ids
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * 返回仍被其他会话引用的附件 id 集合。
   * 无法确认（服务缺失或扫描失败）时返回 undefined，调用方必须保守地保留附件。
   */
  async function sharedAttachmentIds(ids, excludeSessionId) {
    if (typeof ctx.get !== 'function' || ctx.get('attachments') === undefined) return undefined
    let snapshots
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch {
      return undefined
    }
    const shared = new Set()
    for (const snapshot of snapshots) {
      const otherId = String(snapshot?.header?.id ?? '')
      if (otherId.length === 0 || otherId === excludeSessionId) continue
      let otherIds
      try {
        otherIds = await attachmentIdsOfSession(otherId, snapshot)
      } catch {
        return undefined
      }
      for (const id of otherIds) if (ids.has(id)) shared.add(id)
    }
    return shared
  }

  /** 附件对象在宿主文件系统上的位置；服务不支持时返回 undefined。 */
  function attachmentPath(ref, kind) {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
      if (service === undefined) return undefined
      const path = kind === 'image' ? service.imageHostPath(ref) : service.fileHostPath(ref)
      return typeof path === 'string' && path.length > 0 ? path : undefined
    } catch {
      return undefined
    }
  }

  /** 本会话独占、可以删除的附件对象。 */
  async function orphanAttachments(sessionId) {
    let events
    try {
      const handle = await ctx.sessionPersistence.open(sessionId, 'read')
      try {
        events = (await handle.read()).events
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      return { items: [], skipped: 0, unknown: false }
    }
    const refs = collectAttachmentRefs(events)
    if (refs.size === 0) return { items: [], skipped: 0, unknown: false }

    const shared = await sharedAttachmentIds(new Set(refs.keys()), sessionId)
    if (shared === undefined) {
      return { items: [], skipped: refs.size, unknown: true }
    }

    const items = []
    for (const [attachmentId, info] of refs) {
      if (shared.has(attachmentId)) continue
      const path = attachmentPath(info.ref, info.kind)
      if (path === undefined || !(await exists(path))) continue
      items.push({
        kind: 'attachment',
        attachmentId,
        path,
        bytes: await pathSize(path),
      })
    }
    return { items, skipped: shared.size, unknown: false }
  }

  /** 定位一个会话的全部磁盘内容，不做任何修改。 */
  async function planSession(sessionId) {
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    if (snapshot === undefined) throw new Error('会话不存在或已被删除')
    const logPath = snapshot.location?.path
    if (typeof logPath !== 'string' || logPath.length === 0) {
      throw new Error('无法定位该会话的存储文件')
    }

    const storeDir = dirname(logPath)
    const cacheFile = join(
      dshHome(),
      'storages',
      'session_projcache',
      'sessions',
      `${sessionId}.json`,
    )
    const workspaces = ctx.workspaceRegistry.list()
    const workspace = workspaces.find((entity) => entity.sessionIds.includes(sessionId))
    const cwd = snapshot.header?.cwd

    // 优先用插件记录的对话文件夹；没有记录时退回到“工作区的严格子目录”。
    let folder = folderEntry(sessionId)?.folder
    if (folder !== undefined && !(await folderExists(folder))) folder = undefined
    if (folder === undefined && workspace !== undefined && typeof cwd === 'string' && isInside(workspace.path, cwd)) {
      const isRegistered = workspaces.some((entity) => normalize(entity.path) === normalize(cwd))
      if (!isRegistered) folder = cwd
    }

    // 保护：插件存储根或 DSH 数据目录永远不能当作对话文件夹删除。
    if (folder !== undefined) {
      if (workspace !== undefined && normalize(folder) === normalize(workspace.path)) folder = undefined
    }
    if (folder !== undefined) {
      const protectedPaths = [dataRoot, dshHome()]
      for (const protectedPath of protectedPaths) {
        const target = normalize(folder)
        const blocked = normalize(protectedPath)
        if (target === blocked || isInside(folder, protectedPath)) {
          folder = undefined
          break
        }
      }
    }

    const items = []
    if (await exists(storeDir)) items.push({ kind: 'session', path: storeDir, bytes: await pathSize(storeDir) })
    if (await exists(cacheFile)) items.push({ kind: 'cache', path: cacheFile, bytes: await pathSize(cacheFile) })
    if (folder !== undefined && (await exists(folder))) {
      items.push({ kind: 'folder', path: folder, bytes: await pathSize(folder) })
    }

    const attachments = await orphanAttachments(sessionId)
    for (const item of attachments.items) items.push(item)

    return {
      sessionId,
      workspaceId: workspace?.id ?? null,
      workspacePath: workspace?.path ?? null,
      storeDir,
      cacheFile,
      folder: folder ?? null,
      items,
      totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
      attachmentUnknown: attachments.unknown,
      attachmentSkipped: attachments.skipped,
    }
  }

  /** 拒绝仍被其他持有者占用的会话（例如正在窗口中打开）。 */
  async function assertNotOwned(sessionId) {
    let handle
    try {
      handle = await ctx.sessionPersistence.open(sessionId, 'write')
    } catch (error) {
      const text = `${String(error?.name ?? '')} ${String(error?.code ?? '')}`
      if (text.includes('AlreadyOwned') || text.includes('ALREADY')) {
        throw new Error('该对话正在使用中，请先切换到其他对话再操作')
      }
      throw error
    } finally {
      if (handle !== undefined) await handle.close().catch(() => {})
    }
  }

  function entryDir(entryId) {
    return join(trashRoot, entryId)
  }

  /** 附件 id 形如 sha256:<hex>，不能直接当 Windows 文件名。 */
  function safeFileName(text) {
    const name = String(text ?? '')
      .replace(/^sha256:/i, '')
      .replace(/[^A-Za-z0-9._-]/g, '_')
    return name.length > 0 ? name : 'object'
  }

  async function readEntry(entryId) {
    const dir = entryDir(entryId)
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'))
    return { dir, meta }
  }

  async function writeEntry(meta) {
    const dir = entryDir(meta.entryId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
    return dir
  }

  function readSessionHeaderFromLog(file) {
    try {
      if (file.endsWith('.jsonl')) {
        return JSON.parse(readFileSync(file, 'utf8').split('\n')[0])
      }
      const buffer = readFileSync(file)
      const { frames } = scanFrames(buffer)
      if (frames.length === 0) return undefined
      return JSON.parse(zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8').trim())
    } catch {
      return undefined
    }
  }

  /** 崩溃或旧版本留下的无 meta 回收站条目：从 payload 重建 meta。 */
  async function rebuildEntryMeta(entryName, dir) {
    const payload = join(dir, 'payload')
    if (!(await exists(payload))) return undefined
    let header
    const sessionRoot = join(payload, 'session')
    if (await exists(sessionRoot)) {
      const findLog = async (d) => {
        for (const entry of await readdir(d, { withFileTypes: true })) {
          const full = join(d, entry.name)
          if (entry.isDirectory()) {
            const found = await findLog(full)
            if (found !== undefined) return found
          } else if (/^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(entry.name)) {
            return full
          }
        }
        return undefined
      }
      const logFile = await findLog(sessionRoot)
      if (logFile !== undefined) header = readSessionHeaderFromLog(logFile)
    }
    if (header?.id === undefined) return undefined
    const sessionId = String(header.id)
    const cwd = typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined
    const items = []

    const sessionDir = join(payload, 'session')
    if (cwd !== undefined && (await exists(sessionDir))) {
      const originalStore = join(dshHome(), 'sessions', projectKey(cwd), sessionId)
      for (const child of await readdir(sessionDir)) {
        items.push({
          kind: 'session',
          originalPath: originalStore,
          trashPath: join(sessionDir, child),
          bytes: await pathSize(join(sessionDir, child)),
        })
      }
    }

    const cacheDir = join(payload, 'cache')
    if (await exists(cacheDir)) {
      const originalCache = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
      for (const child of await readdir(cacheDir)) {
        items.push({
          kind: 'cache',
          originalPath: originalCache,
          trashPath: join(cacheDir, child),
          bytes: await pathSize(join(cacheDir, child)),
        })
      }
    }

    const folderDir = join(payload, 'folder')
    if (await exists(folderDir)) {
      const recorded = folderEntry(sessionId)?.folder
      for (const child of await readdir(folderDir)) {
        if (typeof recorded !== 'string') continue
        items.push({
          kind: 'folder',
          originalPath: recorded,
          trashPath: join(folderDir, child),
          bytes: await pathSize(join(folderDir, child)),
        })
      }
    }

    const attachmentDir = join(payload, 'attachment')
    if (await exists(attachmentDir)) {
      for (const child of await readdir(attachmentDir)) {
        const hex = String(child).replace(/^sha256:/i, '')
        if (!/^[0-9a-f]{8,}$/i.test(hex)) continue
        items.push({
          kind: 'attachment',
          attachmentId: `sha256:${hex}`,
          originalPath: join(dshHome(), 'attachments', 'v1', 'objects', hex.slice(0, 2), hex),
          trashPath: join(attachmentDir, child),
          bytes: await pathSize(join(attachmentDir, child)),
        })
      }
    }

    if (items.length === 0) return undefined
    const workspaces = ctx.workspaceRegistry.list()
    const workspace = workspaces.find((entity) => entity.sessionIds.includes(sessionId))
    const stamp = Number(String(entryName).split('-')[0]) || Date.now()
    return {
      entryId: entryName,
      sessionId,
      workspaceId: workspace?.id ?? null,
      workspacePath: workspace?.path ?? cwd ?? null,
      folder: folderEntry(sessionId)?.folder ?? null,
      deletedAt: stamp,
      expiresAt: stamp + retentionDays * 86400000,
      totalBytes: items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
      items,
    }
  }

  /** 自动修复无 meta 的回收站条目，并把对应会话从工作区与界面移除。 */
  async function repairOrphanEntries() {
    await mkdir(trashRoot, { recursive: true })
    for (const entry of await readdir(trashRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = entryDir(entry.name)
      if (existsSync(join(dir, 'meta.json'))) continue
      try {
        const meta = await rebuildEntryMeta(entry.name, dir)
        if (meta === undefined) continue
        await writeEntry(meta)
        await detachWorkspace(meta.sessionId)
        forgetFolder(meta.sessionId)
        ctx.emit('api-session/removed', meta.sessionId)
        log(`repaired orphan trash entry ${entry.name}`)
      } catch (error) {
        log(`repair failed ${entry.name}: ${String(error)}`)
      }
    }
  }

  async function detachWorkspace(sessionId) {
    for (const entity of ctx.workspaceRegistry.list()) {
      if (!entity.sessionIds.includes(sessionId)) continue
      try {
        await entity.detachSession(sessionId)
      } catch (error) {
        log(`detach failed: ${String(error)}`)
      }
    }
  }

  /** 从会话控制器取标准的 SessionSummary，用于通知客户端列表。 */
  async function liveSummary(sessionId) {
    try {
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
      if (controller === undefined || typeof controller.list !== 'function') return undefined
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const result = await controller.list({}, AbortSignal.timeout(5000))
        const items = result?.items ?? result?.value?.items ?? []
        const found = items.find((item) => String(item?.sessionId ?? '') === String(sessionId))
        if (found !== undefined) return found
        await delay(150)
      }
    } catch (error) {
      log(`summary lookup failed: ${String(error)}`)
    }
    return undefined
  }

  async function deleteSession(sessionId, mode) {
    await assertNotOwned(sessionId)
    const plan = await planSession(sessionId)
    if (plan.items.length === 0) throw new Error('没有找到可删除的内容')

    if (mode === 'permanent') {
      for (const item of plan.items) await rm(item.path, { recursive: true, force: true })
      await detachWorkspace(sessionId)
      forgetFolder(sessionId)
      ctx.emit('api-session/removed', sessionId)
      return { deleted: true, mode, entryId: null, totalBytes: plan.totalBytes }
    }

    const entryId = `${Date.now()}-${String(sessionId).replace(/^session-/, '').slice(0, 8)}`
    const dir = entryDir(entryId)
    const moved = []
    try {
      for (const item of plan.items) {
        const name =
          item.kind === 'folder'
            ? 'conversation'
            : item.kind === 'attachment'
              ? safeFileName(item.attachmentId)
              : 'session'
        const target = join(dir, 'payload', item.kind, name)
        if (!(await exists(item.path))) continue
        try {
          await movePath(item.path, target)
        } catch (error) {
          if (error?.code === 'ENOENT') continue
          throw error
        }
        moved.push({ kind: item.kind, originalPath: item.path, trashPath: target, bytes: item.bytes })
      }
      if (moved.length === 0) throw new Error('没有文件被移动')
      const meta = {
        entryId,
        sessionId,
        workspaceId: plan.workspaceId,
        workspacePath: plan.workspacePath,
        folder: plan.folder,
        deletedAt: Date.now(),
        expiresAt: Date.now() + retentionDays * 86400000,
        totalBytes: moved.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
        items: moved,
      }
      await writeEntry(meta)
    } catch (error) {
      // 回滚已经移动的内容，避免留下半删除状态
      for (const item of [...moved].reverse()) {
        try {
          await movePath(item.trashPath, item.originalPath)
        } catch (rollbackError) {
          log(`rollback failed ${item.trashPath}: ${String(rollbackError)}`)
        }
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw new Error(`移入回收站失败，已回滚：${String(error?.message ?? error)}`)
    }
    await detachWorkspace(sessionId)
    forgetFolder(sessionId)
    ctx.emit('api-session/removed', sessionId)

    const after = await ctx.sessionPersistence.stat(sessionId)
    return {
      deleted: after === undefined,
      mode: 'trash',
      entryId,
      totalBytes: plan.totalBytes,
      warnings: after === undefined ? [] : ['会话文件仍可被读取，可能被其他进程占用'],
    }
  }

  async function listTrash() {
    await mkdir(trashRoot, { recursive: true })
    const entries = []
    for (const entry of await readdir(trashRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const { meta } = await readEntry(entry.name)
        entries.push(meta)
      } catch {
        /* 忽略损坏条目 */
      }
    }
    return entries.sort((a, b) => b.deletedAt - a.deletedAt)
  }

  async function restoreEntry(entryId) {
    const { dir, meta } = await readEntry(entryId)
    for (const item of [...meta.items].reverse()) {
      if (await exists(item.trashPath)) await movePath(item.trashPath, item.originalPath)
    }
    await rm(dir, { recursive: true, force: true })
    try {
      for (const entity of ctx.workspaceRegistry.list()) {
        if (String(entity.id) !== String(meta.workspaceId)) continue
        await entity.attachSession(meta.sessionId)
      }
    } catch (error) {
      log(`reattach failed: ${String(error)}`)
    }
    if (typeof meta.folder === 'string' && meta.folder.length > 0) {
      rememberFolder(meta.sessionId, meta.workspacePath, meta.folder)
    }
    // api-session/added 的载荷必须是完整的 SessionSummary，传字符串会让列表出现
    // “未命名、无法打开”的坏行；拿不到摘要时退回移除事件。
    const summary = await liveSummary(meta.sessionId)
    if (summary !== undefined) ctx.emit('api-session/added', summary)
    else ctx.emit('api-session/removed', meta.sessionId)
    return { restored: true, sessionId: meta.sessionId }
  }

  async function purgeEntry(entryId) {
    await rm(entryDir(entryId), { recursive: true, force: true })
    return { purged: true }
  }

  async function emptyTrash() {
    const entries = await listTrash()
    const now = Date.now()
    let removed = 0
    let total = entries.reduce((sum, entry) => sum + (Number(entry.totalBytes) || 0), 0)
    for (const entry of entries) {
      if (entry.expiresAt > 0 && entry.expiresAt <= now) {
        await rm(entryDir(entry.entryId), { recursive: true, force: true })
        removed += 1
        total -= Number(entry.totalBytes) || 0
      }
    }
    const cap = maxBytes
    if (cap > 0 && total > cap) {
      for (const entry of entries) {
        if (total <= cap) break
        if (entry.expiresAt > 0 && entry.expiresAt <= now) continue
        if (!(await exists(entryDir(entry.entryId)))) continue
        await rm(entryDir(entry.entryId), { recursive: true, force: true })
        removed += 1
        total -= Number(entry.totalBytes) || 0
      }
    }
    return { removed }
  }

  /** 保存设置；dataRoot 变化时把索引、回收站和设置文件一起搬过去。 */
  async function applySettings(body) {
    const nextRootRaw = typeof body.dataRoot === 'string' ? body.dataRoot.trim() : ''
    if (nextRootRaw !== '') {
      const nextRoot = resolve(nextRootRaw)
      if (normalize(nextRoot) !== normalize(dataRoot)) {
        await mkdir(nextRoot, { recursive: true })
        for (const name of ['index.json', 'trash', 'settings.json']) {
          const source = join(dataRoot, name)
          if (!(await exists(source))) continue
          const target = join(nextRoot, name)
          if (await exists(target)) throw new Error(`目标存储根已包含 ${name}，请换一个空目录`)
          await movePath(source, target)
        }
        dataRoot = nextRoot
        trashRoot = join(dataRoot, 'trash')
      }
    }
    if (typeof body.folderName === 'string' && body.folderName.trim() !== '') {
      folderTemplate = body.folderName.trim()
    }
    if (typeof body.folderRoot === 'string') {
      const candidate = body.folderRoot.trim()
      folderRoot = candidate === '' ? '' : resolve(candidate)
    }
    if (body.retentionDays !== undefined && Number.isFinite(Number(body.retentionDays))) {
      retentionDays = Math.max(0, Number(body.retentionDays))
    }
    if (body.maxBytes !== undefined && Number.isFinite(Number(body.maxBytes))) {
      maxBytes = Math.max(0, Number(body.maxBytes))
    }
    writeSettings()
    return currentSettings()
  }

  /** 当前注册的工作区列表（供设置页显示）。 */
  function listWorkspaces() {
    let list = []
    try {
      list = ctx.workspaceRegistry.list()
    } catch {}
    return list.map((entity) => ({
      id: String(entity.id),
      title: entity.title ?? '',
      path: entity.path,
      sessions: Array.isArray(entity.sessionIds) ? entity.sessionIds.length : 0,
    }))
  }

  /**
   * 迁移一个工作区目录到新路径：
   * 搬目录、改写其下会话日志的 cwd、把会话存储目录移到新项目键、更新注册表与插件索引。
   * 已有会话被占用时整次拒绝；中途失败会回滚目录与日志。
   */
  async function moveWorkspace(workspaceId, newPathRaw) {
    if (typeof newPathRaw !== 'string' || newPathRaw.trim() === '') throw new Error('新路径为空')
    if (!isAbsolute(newPathRaw.trim())) throw new Error('必须填写完整路径')
    const newPath = resolve(newPathRaw.trim())
    const entity = ctx.workspaceRegistry.list().find((item) => String(item.id) === String(workspaceId))
    if (entity === undefined) throw new Error('找不到工作区')
    const oldPath = entity.path
    if (normalize(newPath) === normalize(oldPath)) return { moved: false, path: newPath, sessions: 0 }
    if (/^[a-zA-Z]:\\?$/.test(newPath)) throw new Error('不能移动到盘符根目录')
    if (isInside(oldPath, newPath)) throw new Error('目标路径不能位于原工作区内部')
    if (isInside(newPath, oldPath)) throw new Error('原工作区不能位于目标路径内部')
    if (existsSync(newPath)) {
      const entries = await readdir(newPath)
      if (entries.length > 0) throw new Error('目标目录已存在且不为空，请换一个目录')
      await rm(newPath, { recursive: true, force: true })
    }
    await mkdir(dirname(newPath), { recursive: true })

    const sessions = []
    for (const sessionId of entity.sessionIds) {
      const snapshot = await ctx.sessionPersistence.stat(sessionId)
      if (snapshot === undefined) continue
      await assertNotOwned(sessionId)
      sessions.push({ sessionId, snapshot })
    }

    const movedSessions = []
    let renamed = false
    try {
      await rename(oldPath, newPath)
      renamed = true

      for (const { sessionId, snapshot } of sessions) {
        const logPath = snapshot.location?.path
        if (typeof logPath !== 'string' || logPath.length === 0) continue
        const storeDir = dirname(logPath)
        const projectDir = dirname(storeDir)
        const sessionsRoot = dirname(projectDir)
        const newProject = projectKey(newPath)
        const targetDir = join(sessionsRoot, newProject, basename(storeDir))

        let rewrote = false
        for (const entry of await readdir(storeDir)) {
          const file = join(storeDir, entry)
          if (entry.startsWith('session.') && entry.endsWith('.jsonl.zstd')) {
            rewrote = rewriteHeaderCwd(file, oldPath, newPath) || rewrote
          }
        }

        let finalDir = storeDir
        if (normalize(dirname(storeDir)) !== normalize(dirname(targetDir))) {
          await mkdir(dirname(targetDir), { recursive: true })
          if (existsSync(targetDir)) throw new Error(`目标会话目录已存在：${targetDir}`)
          await rename(storeDir, targetDir)
          finalDir = targetDir
        }
        movedSessions.push({ sessionId, folder: storeDir, target: finalDir, rewrote })
        const cacheFile = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
        await rm(cacheFile, { force: true }).catch(() => {})
      }

      if (typeof entity.mutate !== 'function') throw new Error('工作区实体不支持更新路径')
      await entity.mutate((record) => ({ ...record, path: newPath }))

      // 插件索引里的路径前缀跟随
      const entries = readIndex()
      let changed = false
      for (const key of Object.keys(entries)) {
        const entry = entries[key]
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.workspacePath === 'string' && normalize(entry.workspacePath) === normalize(oldPath)) {
          entry.workspacePath = newPath
          changed = true
        }
        if (
          typeof entry.folder === 'string' &&
          (normalize(entry.folder) === normalize(oldPath) || isInside(oldPath, entry.folder))
        ) {
          entry.folder = newPath + entry.folder.slice(oldPath.length)
          changed = true
        }
      }
      if (changed) writeIndex(entries)

      // 插件数据根 / 文件夹根如果在旧工作区内，一起跟随
      if (normalize(dataRoot) === normalize(oldPath) || isInside(oldPath, dataRoot)) {
        dataRoot = newPath + dataRoot.slice(oldPath.length)
        trashRoot = join(dataRoot, 'trash')
      }
      if (
        folderRoot !== '' &&
        (normalize(folderRoot) === normalize(oldPath) || isInside(oldPath, folderRoot))
      ) {
        folderRoot = newPath + folderRoot.slice(oldPath.length)
      }
      writeSettings()

      for (const { sessionId } of movedSessions) {
        ctx.emit('api-session/removed', sessionId)
        ctx.emit('api-session/added', sessionId)
      }
      log(`workspace ${workspaceId} moved ${oldPath} -> ${newPath}`)
      return { moved: true, path: newPath, sessions: movedSessions.length }
    } catch (error) {
      for (const item of movedSessions) {
        if (existsSync(item.target) && !existsSync(item.folder)) {
          try {
            await rename(item.target, item.folder)
          } catch {}
        }
        if (item.rewrote) {
          try {
            for (const entry of await readdir(item.folder)) {
              const file = join(item.folder, entry)
              if (entry.startsWith('session.') && entry.endsWith('.jsonl.zstd')) {
                rewriteHeaderCwd(file, newPath, oldPath)
              }
            }
          } catch {}
        }
      }
      if (renamed && existsSync(newPath) && !existsSync(oldPath)) {
        try {
          await rename(newPath, oldPath)
        } catch {}
      }
      throw error
    }
  }

  const register = (path, handler) => {
    const server = ctx.webServer
    if (server === undefined || typeof server.register !== 'function') {
      log('web server unavailable; routes are disabled')
      return
    }
    try {
      disposers.push(server.register({ kind: 'exact', path, handler }))
    } catch (error) {
      log(`route ${path} failed: ${String(error)}`)
    }
  }

  const disposers = []

  register(ROUTES.preview, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      const body = await readJsonBody(request)
      const plan = await planSession(String(body.sessionId ?? ''))
      sendJson(response, 200, { ok: true, plan })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.delete, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      const body = await readJsonBody(request)
      const mode = body.mode === 'permanent' ? 'permanent' : 'trash'
      sendJson(response, 200, { ok: true, ...(await deleteSession(String(body.sessionId ?? ''), mode)) })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.trash, async (request, response) => {
    if (request.method !== 'GET' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      sendJson(response, 200, { ok: true, entries: await listTrash() })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.restore, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      const body = await readJsonBody(request)
      sendJson(response, 200, { ok: true, ...(await restoreEntry(String(body.entryId ?? ''))) })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.purge, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      const body = await readJsonBody(request)
      sendJson(response, 200, { ok: true, ...(await purgeEntry(String(body.entryId ?? ''))) })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.empty, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      sendJson(response, 200, { ok: true, ...(await emptyTrash()) })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.settings, async (request, response) => {
    if (!trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      if (request.method === 'GET') {
        return sendJson(response, 200, { ok: true, settings: currentSettings() })
      }
      if (request.method !== 'POST') {
        return sendJson(response, 405, { ok: false, error: '不支持的请求方法' })
      }
      const body = await readJsonBody(request)
      const settings = await applySettings(body)
      sendJson(response, 200, { ok: true, settings })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.workspaces, async (request, response) => {
    if (request.method !== 'GET' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      sendJson(response, 200, { ok: true, workspaces: listWorkspaces() })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  register(ROUTES.workspaceMove, async (request, response) => {
    if (request.method !== 'POST' || !trustedRequest(request)) {
      return sendJson(response, 403, { ok: false, error: '仅允许本机同源请求' })
    }
    try {
      const body = await readJsonBody(request)
      const result = await moveWorkspace(String(body.workspaceId ?? ''), String(body.newPath ?? ''))
      sendJson(response, 200, { ok: true, ...result })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {}
    }
  })

  ctx.effect(() => {
    void (async () => {
      try {
        await repairOrphanEntries()
      } catch (error) {
        log(`startup repair failed: ${String(error)}`)
      }
      try {
        await emptyTrash()
      } catch (error) {
        log(`startup empty failed: ${String(error)}`)
      }
    })()
    const timer = setInterval(() => {
      void emptyTrash().catch((error) => log(`scheduled empty failed: ${String(error)}`))
    }, 6 * 3600 * 1000)
    return () => clearInterval(timer)
  })

  /* ── 新会话：建立专属文件夹并切换工作目录 ─────────────────────── */

  ctx.on('session/created', (session) => {
    queueMicrotask(() => {
      void isolate(session).catch((error) => log(`isolate failed: ${String(error)}`))
    })
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/title') scheduleRename(session)
  })

  ctx.on('session/disposed', (session) => {
    const sessionId = String(session?.id ?? '')
    if (sessionId.length === 0) return
    FORGOTTEN.add(sessionId)
    ISOLATED.delete(sessionId)
    const pending = RENAME_TIMERS.get(sessionId)
    if (pending !== undefined) clearTimeout(pending)
    RENAME_TIMERS.delete(sessionId)
  })
}
