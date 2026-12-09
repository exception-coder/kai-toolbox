import { existsSync } from 'node:fs'
import { createOpencode, type Event, type OpencodeClient, type Part, type Permission } from '@opencode-ai/sdk'
import { activityOutputTail, emitToolActivity, summarizeToolInput } from './toolActivity.js'
import { classifyCommandResult } from './commandExecution.js'
import { prependWindowsExecutionInstructions } from './windowsExecution.js'
import { appendSqlDdlFallbackRule } from './pendingSqlPolicy.js'
import { FORGE_OPENCODE_PROVIDER, opencodeGatewayOptions } from './engine/opencodeGateway.js'
import { safeEngineError } from './engine/embeddedEngineContext.js'
import type { EngineImageInput } from './engine/engineContract.js'

/**
 * OpenCode 引擎：把 opencode（多 provider 的 agent）接成一种引擎，专供第三方 API 模型使用。
 *
 * <p>与把别家模型硬塞进 Claude 引擎不同——opencode 自带 provider-agnostic 的 agent 循环，
 * gpt/gemini/deepseek 等行为正常（不会乱用 Claude 专有的计划模式）。provider/鉴权由 opencode
 * 自己管理（用户 `opencode auth login` 或 opencode.json 配置），本引擎只负责选模型、发消息、转事件。
 *
 * <p>架构：单进程内只起一个 opencode server + 一条全局事件流（SSE），按 sessionID 路由到各会话的
 * emit。事件→统一协议映射：message.part.updated(text.delta)→assistantDelta；tool state→toolUse/toolResult；
 * session.prompt 阻塞到本轮结束→result。
 */
export interface OpencodeTurnCtx {
  text: string
  images?: readonly EngineImageInput[]
  apiBaseUrl?: string
  authToken?: string
  /** Forge 后端生成的可信会话级项目上下文。 */
  developerInstructions?: string
  cwd: string
  /** 形如 "providerID/modelID"（如 openai/gpt-4o、anthropic/claude-3-5-sonnet）；无 "/" 或空则用 opencode 默认模型。 */
  model?: string
  /** 已有 opencode 会话 id（续跑）；无则新建。 */
  sdkSessionId?: string
  signal: AbortSignal
  emit: (e: Record<string, unknown>) => void
  setSdkSessionId: (id: string) => void
  permissionMode: string
  autoApprove: boolean
  toolPolicy: string
}

/** 单个会话本轮的事件聚合状态。 */
interface Handler {
  client: OpencodeClient
  emit: (e: Record<string, unknown>) => void
  assistant: Set<string>   // assistant 消息 id（区分助手文本 vs 用户回显）
  toolUse: Set<string>     // 已 emit toolUse 的 callID
  toolDone: Set<string>    // 已 emit toolResult 的 callID
  lastText: Map<string, string> // partID -> 已发文本（无 delta 时按增量回退）
  hasAssistantText: boolean
  responseModel?: string   // API 实际返回的模型（providerID/modelID）
  directory?: string
  permissionMode: string
  autoApprove: boolean
  toolPolicy: string
}

/** SDK 默认 5s；opencode serve 冷启动需打开本地数据库，负载高时会超过 5s 被误判为启动失败。 */
export const OPENCODE_SERVER_START_TIMEOUT_MS = 30_000

let clientPromise: Promise<OpencodeClient> | null = null
const handlers = new Map<string, Handler>() // opencode sessionID -> Handler

/** 懒启动 opencode server + client，并起一条常驻全局事件流。失败抛错由调用方兜。 */
async function ensureClient(): Promise<OpencodeClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const { client } = await createOpencode({ hostname: '127.0.0.1', timeout: OPENCODE_SERVER_START_TIMEOUT_MS })
      startEventLoop(client)
      console.log('[sidecar] opencode server 已启动')
      return client
    })().catch((e) => {
      clientPromise = null // 失败可重试
      throw e
    })
  }
  return clientPromise
}

/** 全局事件流：断开自动重连；按 sessionID 路由到对应 Handler。 */
function startEventLoop(client: OpencodeClient, signal?: AbortSignal, directory?: string): void {
  void (async () => {
    while (!signal?.aborted) {
      try {
        const events = await client.event.subscribe({ signal, query: directory ? { directory } : undefined })
        for await (const ev of events.stream as AsyncIterable<Event>) {
          try { dispatch(ev) } catch { /* 单事件异常不拖垮整条流 */ }
        }
      } catch (e) {
        if (signal?.aborted) return
        console.warn('[sidecar] opencode 事件流断开，2s 后重连：', e instanceof Error ? e.message : String(e))
      }
      if (!signal?.aborted) await delay(2000)
    }
  })()
}

function dispatch(ev: Event): void {
  if (ev.type === 'message.updated') {
    const info = ev.properties.info
    const h = handlers.get(info.sessionID)
    if (!h) return
    if (info.role === 'assistant') {
      h.assistant.add(info.id)
      if (info.providerID && info.modelID) h.responseModel = `${info.providerID}/${info.modelID}`
    }
    return
  }
  if (ev.type === 'message.part.updated') {
    const part = ev.properties.part
    const h = handlers.get(part.sessionID)
    if (h) handlePart(h, part, ev.properties.delta)
    return
  }
  if (ev.type === 'session.error') {
    const sid = ev.properties.sessionID
    const h = sid ? handlers.get(sid) : undefined
    if (h) h.emit({ type: 'error', code: 'OPENCODE_ERROR', message: stringifyError(ev.properties.error) })
    return
  }
  if (ev.type === 'permission.updated') {
    void handlePermission(ev.properties)
  }
}

async function handlePermission(permission: Permission): Promise<void> {
  const h = handlers.get(permission.sessionID)
  if (!h) return
  const response = automaticPermissionResponse(h, permission)
  if (response) {
    await replyPermission(permission.sessionID, permission.id, response, h.directory, h.emit)
    return
  }
  h.emit({ type: 'permissionRequest', reqId: permission.id, toolName: permission.type,
    input: { title: permission.title, pattern: permission.pattern, ...permission.metadata } })
}

function automaticPermissionResponse(h: Handler, permission: Permission): 'always' | 'reject' | undefined {
  if (h.toolPolicy === 'disabled') return 'reject'
  if (h.toolPolicy === 'consult-readonly' || h.permissionMode === 'plan') {
    return isReadPermission(permission.type) ? 'always' : 'reject'
  }
  if (h.autoApprove || h.permissionMode === 'bypassPermissions') return 'always'
  if (h.permissionMode === 'acceptEdits' && permission.type === 'edit') return 'always'
  return undefined
}

function isReadPermission(type: string): boolean {
  return ['read', 'glob', 'grep', 'list', 'lsp', 'webfetch', 'websearch', 'skill'].includes(type)
}

function handlePart(h: Handler, part: Part, delta: string | undefined): void {
  if (part.type === 'text') {
    // assistant 流式文本带 delta；用户 prompt 回显无 delta，故按 delta 存在性区分，避免把用户输入当助手回复回吐
    if (typeof delta === 'string' && delta.length > 0) {
      h.emit({ type: 'assistantDelta', text: delta })
      h.hasAssistantText = true
      h.lastText.set(part.id, part.text ?? '')
    } else if (h.assistant.has(part.messageID) && typeof part.text === 'string') {
      const prev = h.lastText.get(part.id) ?? ''
      if (part.text.length > prev.length) {
        h.emit({ type: 'assistantDelta', text: part.text.slice(prev.length) })
        h.hasAssistantText = true
        h.lastText.set(part.id, part.text)
      }
    }
    return
  }
  if (part.type === 'tool') {
    const st = part.state
    const activityState = st as typeof st & { title?: string; time?: { start?: number; end?: number } }
    const input = 'input' in st ? st.input : null
    const startedAt = activityState.time?.start
    const endedAt = activityState.time?.end
    const elapsedMs = typeof startedAt === 'number'
      ? Math.max(0, (typeof endedAt === 'number' ? endedAt : Date.now()) - startedAt)
      : undefined
    const emitUse = () => {
      if (h.toolUse.has(part.callID)) return
      h.toolUse.add(part.callID)
      h.emit({ type: 'toolUse', toolCallId: part.callID, toolName: part.tool, input })
    }
    if (st.status === 'running' || st.status === 'pending') {
      emitUse()
      emitToolActivity(h.emit, {
        toolCallId: part.callID,
        toolName: part.tool,
        status: 'inProgress',
        title: activityState.title,
        detail: summarizeToolInput(input),
        elapsedMs,
      })
    } else if (st.status === 'completed' && !h.toolDone.has(part.callID)) {
      emitUse()
      h.toolDone.add(part.callID)
      const output = truncate(st.output ?? '')
      const classification = classifyCommandResult(part.tool, undefined, output, false)
      h.emit({ type: 'toolResult', toolCallId: part.callID, toolName: part.tool, output, isError: false })
      emitToolActivity(h.emit, {
        toolCallId: part.callID,
        toolName: part.tool,
        status: 'completed',
        title: classification?.title ?? activityState.title,
        elapsedMs,
        outputTail: activityOutputTail(output),
        outcome: classification?.outcome,
        severity: classification?.severity,
      })
    } else if (st.status === 'error' && !h.toolDone.has(part.callID)) {
      emitUse()
      h.toolDone.add(part.callID)
      const output = st.error ?? '工具执行失败'
      const classification = classifyCommandResult(part.tool, undefined, String(output), true)
      h.emit({ type: 'toolResult', toolCallId: part.callID, toolName: part.tool, output, isError: true })
      emitToolActivity(h.emit, {
        toolCallId: part.callID,
        toolName: part.tool,
        status: 'failed',
        title: classification?.title ?? activityState.title,
        elapsedMs,
        outputTail: activityOutputTail(output),
        outcome: classification?.outcome,
        severity: classification?.severity,
      })
    }
  }
}

/** 跑一轮 opencode：建/续会话 → prompt（阻塞到本轮结束）→ 转事件 + 收尾。 */
export async function runOpencodeTurn(ctx: OpencodeTurnCtx, createRuntime: typeof createOpencode = createOpencode): Promise<void> {
  let owned: Awaited<ReturnType<typeof createOpencode>> | undefined
  const events = new AbortController()
  const emit = ctx.emit
  const safeContext = { ...ctx, emit: (event: Record<string, unknown>) => {
    emit(event.type === 'error' ? { ...event, message: safeEngineError(event.message, ctx.authToken) } : event)
  } }
  try {
    ctx.signal.throwIfAborted()
    if (ctx.apiBaseUrl || ctx.toolPolicy === 'disabled') {
      const options = ctx.apiBaseUrl ? opencodeGatewayOptions(ctx) : { hostname: '127.0.0.1', port: 0, signal: ctx.signal }
      owned = await createRuntime({ ...(ctx.toolPolicy === 'disabled'
        ? { ...options, config: { ...('config' in options ? options.config : {}), tools: { '*': false },
          permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', external_directory: 'deny' } } }
        : options), timeout: OPENCODE_SERVER_START_TIMEOUT_MS })
      startEventLoop(owned.client, events.signal, ctx.cwd)
    }
    await executeOpencodeTurn(safeContext, owned?.client ?? await ensureClient())
  } catch (e) {
    if (ctx.signal.aborted) {
      ctx.emit({ type: 'result', usage: {}, stopReason: 'interrupted' })
      return
    }
    safeContext.emit({
      type: 'error', code: 'OPENCODE_DOWN',
      message: 'OpenCode 执行失败：' + safeEngineError(e, ctx.authToken),
    })
    ctx.emit({ type: 'result', usage: {}, stopReason: ctx.signal.aborted ? 'interrupted' : 'error' })
  } finally {
    events.abort()
    owned?.server.close()
  }
}

async function executeOpencodeTurn(ctx: OpencodeTurnCtx, client: OpencodeClient): Promise<void> {
  const dir = existsSync(ctx.cwd) ? ctx.cwd : undefined
  const query = dir ? { directory: dir } : undefined
  if (ctx.apiBaseUrl) {
    const effective = await client.config.get({ query, signal: ctx.signal })
    const expected = opencodeGatewayOptions(ctx).config
    const actual = effective.data?.provider?.[FORGE_OPENCODE_PROVIDER]
    if (effective.error || effective.data?.model !== expected.model
      || effective.data?.small_model !== expected.small_model
      || actual?.options?.baseURL !== ctx.apiBaseUrl.trim()
      || actual?.options?.apiKey !== ctx.authToken) {
      throw new Error('OpenCode 运行时配置与会话服务商不一致，已停止请求；请检查受管配置覆盖。')
    }
  }

  let sid = ctx.sdkSessionId
  if (!sid) {
    const created = await client.session.create({ body: {}, query, signal: ctx.signal })
    sid = created.data?.id
    if (!sid) { ctx.emit({ type: 'error', code: 'OPENCODE_ERROR', message: '创建 opencode 会话失败' }); return }
    ctx.setSdkSessionId(sid)
    ctx.emit({ type: 'init', sdkSessionId: sid })
  }

  const h: Handler = {
    client,
    emit: ctx.emit, assistant: new Set(), toolUse: new Set(), toolDone: new Set(), lastText: new Map(), hasAssistantText: false,
    directory: dir, permissionMode: ctx.permissionMode, autoApprove: ctx.autoApprove, toolPolicy: ctx.toolPolicy,
  }
  handlers.set(sid, h)
  const sessionId = sid
  const onAbort = () => { void client.session.abort({ path: { id: sessionId }, query }).catch(() => {}) }
  ctx.signal.addEventListener('abort', onAbort)

  const model = ctx.apiBaseUrl ? { providerID: FORGE_OPENCODE_PROVIDER, modelID: ctx.model!.trim() } : parseModel(ctx.model)
  try {
    ctx.signal.throwIfAborted()
    let disabledTools: Record<string, boolean> | undefined
    if (ctx.toolPolicy === 'disabled') {
      const tools = await client.tool.ids({ query, signal: ctx.signal })
      if (tools.error || !Array.isArray(tools.data)) throw new Error('OpenCode 无法确认工具清单，未发送评审材料')
      disabledTools = Object.fromEntries(tools.data.map(id => [id, false]))
    }
    const res = await client.session.prompt({
      signal: ctx.signal,
      path: { id: sessionId },
      query,
      body: {
        ...(disabledTools ? { tools: disabledTools } : {}),
        ...(model ? { model } : {}),
        ...(ctx.developerInstructions ? { system: ctx.developerInstructions } : {}),
        parts: [
          { type: 'text', text: ctx.toolPolicy === 'disabled' ? ctx.text : prependWindowsExecutionInstructions(appendSqlDdlFallbackRule(ctx.text)) },
          ...(ctx.images ?? []).map(image => ({ type: 'file' as const, mime: image.mediaType,
            url: `data:${image.mediaType};base64,${image.data}` })),
        ],
      },
    })
    if (res.error) {
      ctx.emit({ type: 'error', code: 'OPENCODE_ERROR', message: stringifyError(res.error) })
      return
    }
    if (ctx.toolPolicy === 'disabled' && res.data?.parts?.some(part => part.type === 'tool')) {
      throw new Error('OpenCode 文字评审出现工具记录，结果未确认')
    }
    // SSE may connect late or drop events. The blocking prompt response is authoritative;
    // replay only the suffix not already delivered by message.part.updated.
    for (const part of res.data?.parts ?? []) {
      if (part.type !== 'text' || !part.text) continue
      const previous = h.lastText.get(part.id) ?? ''
      const missing = missingAssistantText(part.text, previous, h.hasAssistantText)
      if (missing) {
        ctx.emit({ type: 'assistantDelta', text: missing })
        h.hasAssistantText = true
        h.lastText.set(part.id, part.text)
      }
    }
    if (!h.hasAssistantText) {
      ctx.emit({ type: 'error', code: 'OPENCODE_EMPTY_RESPONSE', message: 'OpenCode 本轮没有返回助手文本；请检查模型服务和 OpenCode 日志后重试。' })
      return
    }
    const info = res.data?.info
    if (info?.providerID && info?.modelID) h.responseModel = `${info.providerID}/${info.modelID}`
    console.log(`[sidecar] opencode turn done session=${sessionId} requested=${ctx.model ?? '默认'} responded=${h.responseModel ?? '?'}`)
    ctx.emit({ type: 'turnInfo', requestedModel: ctx.model ?? null, responseModel: h.responseModel ?? null, viaGateway: !!ctx.apiBaseUrl, baseUrl: ctx.apiBaseUrl ?? null })
    ctx.emit({ type: 'result', usage: {}, stopReason: 'end_turn' })
  } catch (e) {
    if (ctx.signal.aborted) { ctx.emit({ type: 'result', usage: {}, stopReason: 'interrupted' }); return }
    ctx.emit({ type: 'error', code: 'OPENCODE_QUERY_FAILED', message: e instanceof Error ? e.message : String(e) })
  } finally {
    ctx.signal.removeEventListener('abort', onAbort)
    handlers.delete(sessionId)
  }
}

/** Reconcile the authoritative prompt response with text already sent over SSE. */
export function missingAssistantText(text: string, streamed: string, hasAssistantText: boolean): string {
  return text.startsWith(streamed) ? text.slice(streamed.length) : (hasAssistantText ? '' : text)
}

export async function emitOpencodeModels(cwd: string, emit: (e: Record<string, unknown>) => void, current?: string): Promise<void> {
  try {
    const client = await ensureClient()
    const directory = existsSync(cwd) ? cwd : undefined
    const result = await client.provider.list({ query: directory ? { directory } : undefined })
    if (result.error || !result.data) throw new Error(stringifyError(result.error))
    const connected = new Set(result.data.connected)
    const models = result.data.all
      .filter(provider => connected.has(provider.id))
      .flatMap(provider => Object.values(provider.models).map(model => ({
        value: `${provider.id}/${model.id}`,
        displayName: `${provider.name} / ${model.name}`,
        description: model.status === 'deprecated' ? 'Deprecated' : '',
      })))
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
    emit({ type: 'models', models, current: current ?? null })
  } catch (e) {
    emit({ type: 'warning', code: 'OPENCODE_MODELS_UNAVAILABLE', message: `OpenCode model catalog unavailable: ${e instanceof Error ? e.message : String(e)}` })
  }
}

export async function answerOpencodePermission(
  sdkSessionId: string | undefined, permissionId: string, behavior: string, cwd: string,
  emit: (e: Record<string, unknown>) => void,
): Promise<void> {
  if (!sdkSessionId) return
  await replyPermission(sdkSessionId, permissionId, behavior === 'allow' ? 'once' : 'reject', cwd, emit)
}

export function updateOpencodePermissionPolicy(
  sdkSessionId: string | undefined, permissionMode: string, autoApprove: boolean, toolPolicy: string,
): void {
  if (!sdkSessionId) return
  const handler = handlers.get(sdkSessionId)
  if (!handler) return
  handler.permissionMode = permissionMode
  handler.autoApprove = autoApprove
  handler.toolPolicy = toolPolicy
}

async function replyPermission(
  sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject',
  directory: string | undefined, emit: (e: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const client = handlers.get(sessionId)?.client
    if (!client) return
    const result = await client.postSessionIdPermissionsPermissionId({
      path: { id: sessionId, permissionID: permissionId }, query: directory ? { directory } : undefined,
      body: { response },
    })
    if (result.error) throw new Error(stringifyError(result.error))
  } catch (e) {
    emit({ type: 'error', code: 'OPENCODE_PERMISSION_FAILED', message: `OpenCode permission reply failed: ${e instanceof Error ? e.message : String(e)}` })
  }
}

/** "providerID/modelID" → {providerID, modelID}；无 "/" 前缀则返回 undefined（交给 opencode 默认模型）。 */
function parseModel(m?: string): { providerID: string; modelID: string } | undefined {
  if (!m) return undefined
  const i = m.indexOf('/')
  if (i <= 0 || i >= m.length - 1) return undefined
  return { providerID: m.slice(0, i), modelID: m.slice(i + 1) }
}

function stringifyError(err: unknown): string {
  if (err == null) return 'opencode 错误'
  if (typeof err === 'string') return err
  const o = err as Record<string, unknown>
  if (typeof o.message === 'string') return o.message
  if (o.data && typeof (o.data as Record<string, unknown>).message === 'string') return (o.data as Record<string, unknown>).message as string
  try { return JSON.stringify(err) } catch { return String(err) }
}

function truncate(s: string, max = 4000): string {
  return s.length > max ? s.slice(0, max) + '…(truncated)' : s
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
