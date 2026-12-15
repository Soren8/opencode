import type { Event, Part, PermissionRequest, ToolPart } from "@opencode-ai/sdk/v2"
import { Identifier } from "@opencode-ai/core/id/id"
import {
  labelFromBase,
  parsePairing,
  parseServerFrame,
  permissionDetails,
  remoteErrorMessage,
  toolTitle,
  type ClientFrame,
  type HistoryMessage,
  type PermissionReply,
  type RemoteModel,
  type RemoteModelSelection,
  type RemoteServer,
  type ServerFrame,
} from "./protocol"
import { isRecord } from "../util/record"

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected" | "revoked"

export type RemoteBinding = {
  sessionID: string | null
  title: string
  directory: string
}

export type ConnectionTiming = {
  pingInterval: number
  silenceLimit: number
  watchdogInterval: number
  changedInterval: number
  reconnectBaseDelay: number
  reconnectMaxDelay: number
}

export type RemoteConnectionHooks = {
  binding(): RemoteBinding
  createSession(): Promise<RemoteBinding>
  prompt(input: { sessionID: string; text: string; messageID: string }): Promise<void>
  abort(sessionID: string): Promise<void>
  replyPermission(input: { requestID: string; reply: PermissionReply; sessionID: string | null }): Promise<void>
  history(sessionID: string, limit: number): Promise<HistoryMessage[]>
  status(status: ConnectionStatus, detail?: string): void
  revoked(server: RemoteServer): void
  model(): RemoteModelSelection | null
  models(): RemoteModel[]
  selectModel(input: { providerID: string; modelID: string; variant?: string | null }): RemoteModelSelection
}

export type RemoteConnectionOptions = {
  server: RemoteServer
  hooks: RemoteConnectionHooks
  host: string
  version: string
  fetch?: typeof fetch
  timing?: Partial<ConnectionTiming>
}

const defaultTiming: ConnectionTiming = {
  pingInterval: 20_000,
  silenceLimit: 60_000,
  watchdogInterval: 5_000,
  changedInterval: 500,
  reconnectBaseDelay: 1_000,
  reconnectMaxDelay: 30_000,
}

type SocketEvent = {
  data?: unknown
  code?: number
  reason?: string
}

type RemoteSocket = {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  ping?(): void
  terminate?(): void
  addEventListener(type: string, listener: (event: SocketEvent) => void): void
}

type TextTracker = {
  kind: "answer" | "thinking"
  sent: string
}

type ToolTracker = {
  sentTitle?: string
  sentStatus?: "running" | "completed" | "error"
  status: "running" | "completed" | "error"
  title: string
}

type ActivePrompt = {
  id: string
  sessionID: string
  userMessageID: string
  assistantIDs: Set<string>
  textParts: Map<string, TextTracker>
  toolParts: Map<string, ToolTracker>
}

function websocketURL(base: string) {
  const url = new URL(base)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/remote/ws`
  return url.toString()
}

function openSocket(url: string, headers: Record<string, string>): RemoteSocket {
  const Constructor = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => RemoteSocket
  return new Constructor(url, { headers })
}

export async function checkRemoteToken(base: string, token: string, fetchImpl: typeof fetch = fetch) {
  try {
    const response = await fetchImpl(`${base}/remote/token`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 204) return "valid" as const
    if (response.status === 401) return "revoked" as const
    return "unknown" as const
  } catch {
    return "unknown" as const
  }
}

async function responseError(response: Response) {
  const body = await response.text().catch(() => "")
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body)
      if (isRecord(parsed)) {
        if (typeof parsed.error === "string" && parsed.error) return parsed.error
        if (typeof parsed.message === "string" && parsed.message) return parsed.message
      }
    } catch {}
    const trimmed = body.trim()
    if (trimmed && trimmed.length <= 300) return trimmed
  }
  return `Pairing failed (${response.status})`
}

export async function claimRemote(
  pairing: string,
  options: { deviceName: string; remember: boolean; fetch?: typeof fetch },
): Promise<{ ok: true; server: RemoteServer } | { ok: false; error: string }> {
  const parsed = parsePairing(pairing)
  if (!parsed) {
    return { ok: false, error: "Enter a pairing string like https://chat.example.com/ABCD-EFGH" }
  }
  const fetchImpl = options.fetch ?? fetch
  let response: Response
  try {
    response = await fetchImpl(`${parsed.base}/remote/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: parsed.code,
        device_name: options.deviceName,
        remember: options.remember,
      }),
    })
  } catch (error) {
    return { ok: false, error: remoteErrorMessage(error) }
  }
  if (!response.ok) return { ok: false, error: await responseError(response) }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { ok: false, error: "Pairing response was invalid" }
  }
  if (
    !isRecord(payload) ||
    typeof payload.token !== "string" ||
    !payload.token ||
    typeof payload.device_id !== "string" ||
    !payload.device_id
  ) {
    return { ok: false, error: "Pairing response was invalid" }
  }
  return {
    ok: true,
    server: {
      base: parsed.base,
      token: payload.token,
      device_id: payload.device_id,
      label: labelFromBase(parsed.base),
    },
  }
}

export class RemoteConnection {
  private readonly server: RemoteServer
  private readonly hooks: RemoteConnectionHooks
  private readonly host: string
  private readonly version: string
  private readonly fetchImpl: typeof fetch
  private readonly timing: ConnectionTiming
  private socket?: RemoteSocket
  private started = false
  private stopped = false
  private attempt = 0
  private lastSeen = 0
  private lastBinding?: RemoteBinding
  private active?: ActivePrompt
  private pingTimer?: ReturnType<typeof setInterval>
  private watchdogTimer?: ReturnType<typeof setInterval>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private changedTimer?: ReturnType<typeof setTimeout>
  private lastChangedSent = 0
  private changedPending = false
  private nonChatTurn = false
  private lastModel?: string

  constructor(options: RemoteConnectionOptions) {
    this.server = options.server
    this.hooks = options.hooks
    this.host = options.host
    this.version = options.version
    this.fetchImpl = options.fetch ?? fetch
    this.timing = { ...defaultTiming, ...options.timing }
  }

  start() {
    if (this.started) return
    this.started = true
    this.stopped = false
    this.attempt = 0
    this.hooks.status("connecting")
    this.connect()
  }

  stop() {
    if (!this.started && !this.socket) return
    this.started = false
    this.stopped = true
    this.clearTimers()
    this.clearChanged()
    this.active = undefined
    const socket = this.socket
    this.socket = undefined
    if (socket) {
      try {
        socket.close(1000, "stopped")
      } catch {}
    }
    this.hooks.status("disconnected")
  }

  setBinding(binding: RemoteBinding) {
    const previous = this.lastBinding
    const sessionChanged = previous?.sessionID !== binding.sessionID
    const changed =
      !previous ||
      previous.sessionID !== binding.sessionID ||
      previous.title !== binding.title ||
      previous.directory !== binding.directory
    if (!changed) return
    if (sessionChanged) this.clearChanged()
    if (!this.isOpen()) return
    this.sendBinding(binding, !binding.sessionID)
    this.lastBinding = binding
  }

  setModel(model: RemoteModelSelection | null) {
    if (!this.isOpen()) return
    this.sendModel(null, model)
  }

  handleEvent(event: Event) {
    if (!this.isOpen()) return
    switch (event.type) {
      case "message.updated": {
        const info = event.properties.info
        const active = this.active
        if (active && info.sessionID === active.sessionID) {
          if (info.id === active.userMessageID) return
          if (info.role === "assistant" && info.parentID === active.userMessageID) {
            active.assistantIDs.add(info.id)
            if (info.error) this.completeActivePrompt("error", remoteErrorMessage(info.error))
            return
          }
          if (info.role === "assistant" && active.assistantIDs.has(info.id)) {
            if (info.error) this.completeActivePrompt("error", remoteErrorMessage(info.error))
            return
          }
        }
        this.noteTranscriptChange(info.sessionID, event)
        return
      }
      case "message.part.updated": {
        const part = event.properties.part
        const active = this.active
        if (active && part.sessionID === active.sessionID) {
          if (part.messageID === active.userMessageID) return
          if (active.assistantIDs.has(part.messageID)) {
            this.handlePart(part)
            return
          }
        }
        this.noteTranscriptChange(part.sessionID, event)
        return
      }
      case "message.part.delta": {
        const properties = event.properties
        const active = this.active
        if (
          active &&
          properties.sessionID === active.sessionID &&
          properties.messageID !== active.userMessageID &&
          active.assistantIDs.has(properties.messageID)
        ) {
          if (properties.field === "text") {
            const tracker = active.textParts.get(properties.partID)
            if (tracker) {
              tracker.sent += properties.delta
              this.send({ type: "delta", id: active.id, channel: tracker.kind, text: properties.delta })
            }
          }
          return
        }
        this.noteTranscriptChange(properties.sessionID, event)
        return
      }
      case "message.part.removed": {
        if (this.belongsToActive(event)) return
        this.noteTranscriptChange(event.properties.sessionID, event)
        return
      }
      case "message.removed": {
        if (this.belongsToActive(event)) return
        this.noteTranscriptChange(event.properties.sessionID, event)
        return
      }
      case "permission.asked": {
        const active = this.active
        if (!active || event.properties.sessionID !== active.sessionID) return
        const details = permissionDetails(event.properties as PermissionRequest)
        this.send({
          type: "permission",
          id: active.id,
          request_id: event.properties.id,
          title: details.title,
          kind: details.kind,
          detail: details.detail,
        })
        return
      }
      case "permission.replied":
        return
      case "session.status": {
        const active = this.active
        const properties = event.properties
        if (active && properties.sessionID === active.sessionID) {
          if (properties.status.type === "idle") this.completeActivePrompt("done")
          return
        }
        if (
          properties.status.type === "idle" &&
          this.nonChatTurn &&
          this.boundSessionID() === properties.sessionID
        ) {
          this.nonChatTurn = false
          this.changedPending = true
          this.flushChanged()
        }
        return
      }
      case "session.error": {
        const sessionID = event.properties.sessionID
        const active = this.active
        if (active && sessionID && sessionID === active.sessionID) {
          this.completeActivePrompt("error", remoteErrorMessage(event.properties.error))
          return
        }
        if (sessionID) this.noteTranscriptChange(sessionID, event)
        return
      }
      case "session.next.revert.staged":
      case "session.next.revert.cleared":
      case "session.next.revert.committed": {
        this.noteTranscriptChange(event.properties.sessionID, event)
        return
      }
      default:
        return
    }
  }

  private connect() {
    if (this.stopped) return
    this.clearSocketTimers()
    let socket: RemoteSocket
    try {
      socket = openSocket(websocketURL(this.server.base), {
        Authorization: `Bearer ${this.server.token}`,
      })
    } catch {
      void this.verifyAndReconnect()
      return
    }
    this.socket = socket

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return
      this.attempt = 0
      this.lastSeen = Date.now()
      this.hooks.status("connected")
      const binding = this.hooks.binding()
      this.lastBinding = binding
      this.sendBinding(binding, true)
      this.lastModel = undefined
      this.sendModel(null, this.hooks.model())
      this.startTimers(socket)
    })
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return
      this.lastSeen = Date.now()
      if (typeof event.data !== "string") return
      const frame = parseServerFrame(event.data)
      if (frame) void this.handleFrame(frame).catch(() => undefined)
    })
    const touch = () => {
      if (this.socket !== socket) return
      this.lastSeen = Date.now()
    }
    socket.addEventListener("ping", touch)
    socket.addEventListener("pong", touch)
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.clearSocketTimers()
      this.active = undefined
      this.clearChanged()
      if (this.stopped) return
      if (event.code === 4401) {
        this.revoke()
        return
      }
      void this.verifyAndReconnect()
    })
    socket.addEventListener("error", () => undefined)
  }

  private async verifyAndReconnect() {
    const status = await checkRemoteToken(this.server.base, this.server.token, this.fetchImpl)
    if (this.stopped) return
    if (status === "revoked") {
      this.revoke()
      return
    }
    this.scheduleReconnect()
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(
      this.timing.reconnectBaseDelay * 2 ** this.attempt,
      this.timing.reconnectMaxDelay,
    )
    this.attempt += 1
    this.hooks.status("reconnecting")
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (!this.stopped) this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private revoke() {
    if (this.stopped) return
    this.stopped = true
    this.started = false
    this.clearTimers()
    this.clearChanged()
    this.active = undefined
    const socket = this.socket
    this.socket = undefined
    if (socket) {
      try {
        socket.close(1000, "revoked")
      } catch {}
    }
    this.hooks.status("revoked")
    this.hooks.revoked(this.server)
  }

  private startTimers(socket: RemoteSocket) {
    this.clearSocketTimers()
    this.pingTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== 1) return
      try {
        socket.ping?.()
      } catch {}
    }, this.timing.pingInterval)
    this.pingTimer.unref?.()
    this.watchdogTimer = setInterval(() => {
      if (this.socket !== socket) return
      if (Date.now() - this.lastSeen <= this.timing.silenceLimit) return
      this.lastSeen = Date.now()
      try {
        socket.close(1001, "timeout")
      } catch {
        try {
          socket.terminate?.()
        } catch {}
      }
    }, this.timing.watchdogInterval)
    this.watchdogTimer.unref?.()
  }

  private clearSocketTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.pingTimer = undefined
    this.watchdogTimer = undefined
  }

  private clearTimers() {
    this.clearSocketTimers()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private clearChanged() {
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = undefined
    this.lastChangedSent = 0
    this.changedPending = false
    this.nonChatTurn = false
  }

  private isOpen() {
    return this.socket !== undefined && this.socket.readyState === 1
  }

  private send(frame: ClientFrame) {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(frame))
    } catch {}
  }

  private sendBinding(binding: RemoteBinding, hello: boolean) {
    if (hello) {
      this.send({
        type: "hello",
        session_id: binding.sessionID,
        title: binding.title,
        directory: binding.directory,
        host: this.host,
        version: this.version,
      })
      return
    }
    if (!binding.sessionID) return
    this.send({
      type: "session",
      session_id: binding.sessionID,
      title: binding.title,
      directory: binding.directory,
    })
  }

  private sendModel(id: string | null, model: RemoteModelSelection | null) {
    if (!model) return
    const key = JSON.stringify([model.provider_id, model.model_id, model.variant])
    if (id === null && key === this.lastModel) return
    this.lastModel = key
    this.send({ type: "model", id, ...model })
  }

  private boundSessionID() {
    return this.hooks.binding().sessionID
  }

  private belongsToActive(event: Event) {
    const active = this.active
    if (!active) return false
    switch (event.type) {
      case "message.updated": {
        const info = event.properties.info
        return (
          info.sessionID === active.sessionID &&
          (info.id === active.userMessageID ||
            (info.role === "assistant" && info.parentID === active.userMessageID) ||
            active.assistantIDs.has(info.id))
        )
      }
      case "message.part.updated": {
        const part = event.properties.part
        return (
          part.sessionID === active.sessionID &&
          (part.messageID === active.userMessageID || active.assistantIDs.has(part.messageID))
        )
      }
      case "message.part.delta": {
        const properties = event.properties
        return (
          properties.sessionID === active.sessionID &&
          (properties.messageID === active.userMessageID || active.assistantIDs.has(properties.messageID))
        )
      }
      case "message.part.removed": {
        const properties = event.properties
        return (
          properties.sessionID === active.sessionID &&
          (properties.messageID === active.userMessageID || active.assistantIDs.has(properties.messageID))
        )
      }
      case "message.removed": {
        const properties = event.properties
        return (
          properties.sessionID === active.sessionID &&
          (properties.messageID === active.userMessageID || active.assistantIDs.has(properties.messageID))
        )
      }
      case "permission.asked":
        return event.properties.sessionID === active.sessionID
      case "session.status":
        return event.properties.sessionID === active.sessionID
      case "session.error":
        return event.properties.sessionID === active.sessionID
      default:
        return false
    }
  }

  private noteTranscriptChange(sessionID: string, event: Event) {
    const bound = this.boundSessionID()
    if (!bound || bound !== sessionID) return
    if (this.belongsToActive(event)) return
    if (event.type === "message.updated" && event.properties.info.role === "user") {
      this.nonChatTurn = true
    }
    this.scheduleChanged()
  }

  private scheduleChanged() {
    if (!this.isOpen()) return
    this.changedPending = true
    if (this.changedTimer) return
    const remaining = this.timing.changedInterval - (Date.now() - this.lastChangedSent)
    if (remaining <= 0) {
      this.flushChanged()
      return
    }
    this.changedTimer = setTimeout(() => {
      this.changedTimer = undefined
      this.flushChanged()
    }, remaining)
    this.changedTimer.unref?.()
  }

  private flushChanged() {
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = undefined
    if (!this.changedPending) return
    this.changedPending = false
    if (!this.isOpen()) return
    const sessionID = this.boundSessionID()
    if (!sessionID) return
    this.send({ type: "changed", session_id: sessionID })
    this.lastChangedSent = Date.now()
  }

  private handlePart(part: Part) {
    const active = this.active
    if (!active) return
    if (part.sessionID !== active.sessionID) return
    if (part.messageID === active.userMessageID || !active.assistantIDs.has(part.messageID)) return
    if (part.type === "text" || part.type === "reasoning") {
      const kind = part.type === "text" ? "answer" : "thinking"
      const existing = active.textParts.get(part.id)
      if (!existing) {
        const tracker: TextTracker = { kind, sent: "" }
        active.textParts.set(part.id, tracker)
        if (!part.text) return
        tracker.sent = part.text
        this.send({ type: "delta", id: active.id, channel: kind, text: part.text })
        return
      }
      if (existing.kind !== kind) existing.kind = kind
      if (!part.text.startsWith(existing.sent)) return
      const suffix = part.text.slice(existing.sent.length)
      if (!suffix) return
      existing.sent = part.text
      this.send({ type: "delta", id: active.id, channel: existing.kind, text: suffix })
      return
    }
    if (part.type === "tool") {
      this.handleToolPart(active, part)
    }
  }

  private handleToolPart(active: ActivePrompt, part: ToolPart) {
    const status = part.state.status
    if (status === "pending") return
    const nextStatus = status === "completed" ? "completed" : status === "error" ? "error" : "running"
    const title = toolTitle(part)
    const existing = active.toolParts.get(part.id)
    if (existing?.sentTitle === title) {
      existing.status = nextStatus
      existing.sentStatus = nextStatus
      return
    }
    const tracker: ToolTracker = existing ?? {
      status: nextStatus,
      title,
    }
    tracker.status = nextStatus
    tracker.sentStatus = nextStatus
    tracker.sentTitle = title
    tracker.title = title
    active.toolParts.set(part.id, tracker)
    this.send({
      type: "tool",
      id: active.id,
      name: part.tool,
      title,
      status: nextStatus,
    })
  }

  private completeActivePrompt(kind: "done" | "error", message?: string) {
    const active = this.active
    if (!active) return
    this.active = undefined
    if (kind === "done") {
      this.send({ type: "done", id: active.id })
    } else {
      this.send({ type: "error", id: active.id, message: message || "OpenCode error" })
    }
  }

  private async handleFrame(frame: ServerFrame) {
    switch (frame.type) {
      case "prompt":
        await this.handlePrompt(frame)
        return
      case "abort":
        await this.handleAbort(frame)
        return
      case "permission_reply":
        await this.handlePermissionReply(frame)
        return
      case "history":
        await this.handleHistory(frame)
        return
      case "new_session":
        await this.handleNewSession()
        return
      case "models":
        this.send({ type: "models", id: frame.id, current: this.hooks.model(), models: this.hooks.models() })
        return
      case "set_model":
        this.handleSetModel(frame)
        return
    }
  }

  private async handlePrompt(frame: Extract<ServerFrame, { type: "prompt" }>) {
    if (this.active) {
      this.send({ type: "error", id: frame.id, message: "A prompt is already running" })
      return
    }
    let binding = this.hooks.binding()
    let sessionID = binding.sessionID
    if (!sessionID) {
      try {
        binding = await this.hooks.createSession()
        sessionID = binding.sessionID
        if (!sessionID) throw new Error("Failed to create session")
        this.lastBinding = binding
        this.send({
          type: "session",
          session_id: sessionID,
          title: binding.title,
          directory: binding.directory,
        })
      } catch (error) {
        this.send({ type: "error", id: frame.id, message: remoteErrorMessage(error) })
        return
      }
    }
    const active: ActivePrompt = {
      id: frame.id,
      sessionID,
      userMessageID: Identifier.ascending("message"),
      assistantIDs: new Set(),
      textParts: new Map(),
      toolParts: new Map(),
    }
    this.active = active
    try {
      await this.hooks.prompt({ sessionID, text: frame.text, messageID: active.userMessageID })
    } catch (error) {
      if (this.active === active) this.completeActivePrompt("error", remoteErrorMessage(error))
    }
  }

  private async handleAbort(frame: Extract<ServerFrame, { type: "abort" }>) {
    const active = this.active
    const sessionID = active?.sessionID ?? this.hooks.binding().sessionID
    if (sessionID) {
      await this.hooks.abort(sessionID).catch(() => undefined)
    }
    if (active) {
      this.send({ type: "error", id: active.id, message: "Aborted" })
      this.active = undefined
    }
    void frame
  }

  private async handlePermissionReply(frame: Extract<ServerFrame, { type: "permission_reply" }>) {
    const sessionID = this.active?.sessionID ?? this.hooks.binding().sessionID
    await this.hooks
      .replyPermission({ requestID: frame.request_id, reply: frame.reply, sessionID })
      .catch(() => undefined)
  }

  private async handleHistory(frame: Extract<ServerFrame, { type: "history" }>) {
    const limit = Number.isFinite(frame.limit) ? Math.max(0, Math.floor(frame.limit)) : 50
    const sessionID = this.hooks.binding().sessionID
    if (!sessionID || limit === 0) {
      this.send({ type: "history", id: frame.id, session_id: sessionID, messages: [] })
      return
    }
    try {
      const messages = await this.hooks.history(sessionID, limit)
      this.send({ type: "history", id: frame.id, session_id: sessionID, messages })
    } catch {
      this.send({ type: "history", id: frame.id, session_id: sessionID, messages: [] })
    }
  }

  private handleSetModel(frame: Extract<ServerFrame, { type: "set_model" }>) {
    try {
      const model = this.hooks.selectModel({
        providerID: frame.provider_id,
        modelID: frame.model_id,
        variant: frame.variant,
      })
      this.sendModel(frame.id, model)
    } catch (error) {
      this.send({ type: "error", id: frame.id, message: remoteErrorMessage(error) })
    }
  }

  private async handleNewSession() {
    try {
      const binding = await this.hooks.createSession()
      if (!binding.sessionID) return
      this.lastBinding = binding
      this.send({
        type: "session",
        session_id: binding.sessionID,
        title: binding.title,
        directory: binding.directory,
      })
    } catch {
      return
    }
  }
}
