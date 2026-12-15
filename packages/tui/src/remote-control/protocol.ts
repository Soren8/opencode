import type { Part, PermissionRequest, ToolPart } from "@opencode-ai/sdk/v2"
import { isRecord } from "../util/record"

export type RemoteServer = {
  base: string
  token: string
  device_id: string
  label: string
}

export type PairingInput = {
  base: string
  code: string
}

export type HistoryMessage = {
  role: "user" | "assistant"
  text: string
}

export type PermissionReply = "once" | "always" | "reject"

export type RemoteModel = {
  provider_id: string
  provider_name: string
  model_id: string
  name: string
  variants: string[]
}

export type RemoteModelSelection = {
  provider_id: string
  model_id: string
  variant: string | null
}

export type ServerFrame =
  | { type: "prompt"; id: string; text: string }
  | { type: "abort"; id: string }
  | { type: "permission_reply"; request_id: string; reply: PermissionReply }
  | { type: "history"; id: string; limit: number }
  | { type: "new_session" }
  | { type: "models"; id: string }
  | { type: "set_model"; id: string; provider_id: string; model_id: string; variant?: string | null }

export type ClientFrame =
  | {
      type: "hello"
      session_id: string | null
      title: string
      directory: string
      host: string
      version: string
    }
  | { type: "session"; session_id: string; title: string; directory: string }
  | { type: "delta"; id: string; channel: "answer" | "thinking"; text: string }
  | { type: "tool"; id: string; name: string; title: string; status: "running" | "completed" | "error" }
  | { type: "permission"; id: string; request_id: string; title: string; kind: string; detail: string }
  | { type: "done"; id: string }
  | { type: "error"; id: string | null; message: string }
  | { type: "history"; id: string; session_id: string | null; messages: HistoryMessage[] }
  | { type: "changed"; session_id: string }
  | { type: "models"; id: string; current: RemoteModelSelection | null; models: RemoteModel[] }
  | ({ type: "model"; id: string | null } & RemoteModelSelection)

export function parsePairing(input: string): PairingInput | undefined {
  const value = input.trim()
  const slash = value.lastIndexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  let base = value.slice(0, slash).trim()
  const rawCode = value.slice(slash + 1).trim()
  if (!base || !rawCode) return undefined
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(base)) base = `https://${base}`
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  const path = url.pathname.replace(/\/+$/, "")
  const code = rawCode.replace(/-/g, "").toUpperCase()
  if (!code) return undefined
  return { base: `${url.origin}${path}`, code }
}

export function labelFromBase(base: string) {
  try {
    return new URL(base).hostname || base
  } catch {
    return base
  }
}

export function parseServerFrame(raw: string): ServerFrame | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value.type !== "string") return undefined
  if (value.type === "prompt" && typeof value.id === "string" && typeof value.text === "string") {
    return { type: "prompt", id: value.id, text: value.text }
  }
  if (value.type === "abort" && typeof value.id === "string") {
    return { type: "abort", id: value.id }
  }
  if (
    value.type === "permission_reply" &&
    typeof value.request_id === "string" &&
    (value.reply === "once" || value.reply === "always" || value.reply === "reject")
  ) {
    return { type: "permission_reply", request_id: value.request_id, reply: value.reply }
  }
  if (value.type === "history" && typeof value.id === "string" && typeof value.limit === "number") {
    return { type: "history", id: value.id, limit: value.limit }
  }
  if (value.type === "new_session") {
    return { type: "new_session" }
  }
  if (value.type === "models" && typeof value.id === "string") {
    return { type: "models", id: value.id }
  }
  if (
    value.type === "set_model" &&
    typeof value.id === "string" &&
    typeof value.provider_id === "string" &&
    typeof value.model_id === "string"
  ) {
    const frame = { type: "set_model" as const, id: value.id, provider_id: value.provider_id, model_id: value.model_id }
    if (!("variant" in value)) return frame
    if (value.variant !== null && typeof value.variant !== "string") return undefined
    return { ...frame, variant: value.variant }
  }
  return undefined
}

export function toolTitle(part: ToolPart) {
  if (part.state.status === "completed") return part.state.title || part.tool
  if (part.state.status === "running") {
    if (part.state.title) return part.state.title
    const input = isRecord(part.state.input) ? part.state.input : {}
    const first = [
      input.command,
      input.filePath,
      input.file_path,
      input.path,
      input.pattern,
      input.url,
      input.query,
      input.description,
    ].find((value): value is string => typeof value === "string" && value.length > 0)
    return first ?? part.tool
  }
  return part.tool
}

export function permissionDetails(request: PermissionRequest) {
  const kind = request.permission
  const metadata = isRecord(request.metadata) ? request.metadata : {}
  const input = isRecord(metadata.input) ? metadata.input : {}
  const patterns = request.patterns.filter((item): item is string => typeof item === "string")
  const first = patterns[0] ?? ""
  const text = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key] ?? metadata[key]
      if (typeof value === "string" && value) return value
    }
    return ""
  }
  if (kind === "bash" || kind === "shell") {
    return { title: "run a shell command", kind, detail: text("command") || first }
  }
  if (kind === "edit") {
    return { title: "edit a file", kind, detail: text("filePath", "filepath", "path") || first }
  }
  if (kind === "read") {
    return { title: "read a file", kind, detail: text("filePath", "filepath", "path") || first }
  }
  if (kind === "webfetch") {
    return { title: "fetch a URL", kind, detail: text("url") || first }
  }
  if (kind === "websearch") {
    return { title: "search the web", kind, detail: text("query") || first }
  }
  if (kind === "task") {
    return { title: "run a task", kind, detail: text("description", "subagent_type") || first }
  }
  if (kind === "external_directory") {
    return { title: "access an external directory", kind, detail: first }
  }
  if (kind === "doom_loop") {
    return { title: "continue after repeated failures", kind, detail: "" }
  }
  return { title: `use ${kind}`, kind, detail: first }
}

export function formatHistory(messages: Array<{ info: { role: string }; parts: Part[] }>): HistoryMessage[] {
  const result: HistoryMessage[] = []
  for (const message of messages) {
    if (message.info.role === "user") {
      const text = message.parts
        .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text" && !part.ignored && !part.synthetic)
        .map((part) => part.text)
        .join("\n")
      if (text.trim()) result.push({ role: "user", text })
      continue
    }
    if (message.info.role !== "assistant") continue
    const chunks: string[] = []
    let text = ""
    const flush = () => {
      if (!text) return
      chunks.push(text)
      text = ""
    }
    for (const part of message.parts) {
      if (part.type === "text" && !part.ignored && !part.synthetic) {
        text += part.text
        continue
      }
      if (part.type !== "tool") continue
      flush()
      chunks.push(`› ${toolTitle(part)}`)
    }
    flush()
    const body = chunks.join("\n").replace(/\n+$/, "")
    if (body.trim()) result.push({ role: "assistant", text: body })
  }
  return result
}

export function remoteErrorMessage(error: unknown) {
  if (isRecord(error)) {
    if (error.name === "MessageAbortedError") return "Aborted"
    if (isRecord(error.data) && typeof error.data.message === "string" && error.data.message) return error.data.message
    if (typeof error.message === "string" && error.message) return error.message
    if (typeof error.name === "string" && error.name) return error.name
  }
  if (error instanceof Error) return error.message || error.name
  return "OpenCode error"
}
