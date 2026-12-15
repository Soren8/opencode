import { expect, test } from "bun:test"
import type { Event } from "@opencode-ai/sdk/v2"
import {
  claimRemote,
  checkRemoteToken,
  type ConnectionStatus,
  type RemoteBinding,
  type RemoteConnectionHooks,
  RemoteConnection,
} from "../../src/remote-control/connection"
import type { RemoteModel, RemoteModelSelection } from "../../src/remote-control/protocol"

type WsLike = {
  send(data: string): void
  close(code?: number, reason?: string): void
}

type ClientFrame = Record<string, unknown>

function waitFor<T>(fn: () => T | undefined, label: string, timeout = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      const value = fn()
      if (value !== undefined) {
        resolve(value)
        return
      }
      if (Date.now() - start > timeout) {
        reject(new Error(`timed out waiting for ${label}`))
        return
      }
      setTimeout(tick, 5)
    }
    tick()
  })
}

function event(type: string, properties: Record<string, unknown>): Event {
  return { id: "evt", type, properties } as unknown as Event
}

function fakeServer(options?: { token?: string; tokenStatus?: number; rejectUpgrade?: boolean; closeOnOpen?: number }) {
  const token = options?.token ?? "tok"
  const frames: ClientFrame[] = []
  const sockets = new Set<WsLike>()
  const statuses: ConnectionStatus[] = []
  let opens = 0
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/remote/token") {
        const status = options?.tokenStatus ?? (req.headers.get("authorization") === `Bearer ${token}` ? 204 : 401)
        return new Response(null, { status })
      }
      if (url.pathname === "/remote/ws") {
        if (options?.rejectUpgrade) return new Response("", { status: 401 })
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("", { status: 401 })
        return srv.upgrade(req) ? undefined : new Response("", { status: 500 })
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open(ws) {
        opens += 1
        sockets.add(ws)
        if (options?.closeOnOpen !== undefined) {
          const code = options.closeOnOpen
          setTimeout(() => ws.close(code, "test"), 10)
        }
      },
      message(_ws, raw) {
        frames.push(JSON.parse(String(raw)) as ClientFrame)
      },
      close(ws) {
        sockets.delete(ws)
      },
    },
  })
  return {
    base: `http://127.0.0.1:${server.port}`,
    token,
    frames,
    statuses,
    get opens() {
      return opens
    },
    hasSocket() {
      return sockets.size > 0
    },
    send(frame: Record<string, unknown>) {
      for (const socket of sockets) socket.send(JSON.stringify(frame))
    },
    close(code: number) {
      for (const socket of sockets) socket.close(code, "test")
    },
    stop() {
      server.stop(true)
    },
  }
}

function makeConnection(
  base: string,
  overrides?: {
    binding?: () => RemoteBinding
    createSession?: () => Promise<RemoteBinding>
    history?: (sessionID: string, limit: number) => Promise<{ role: "user" | "assistant"; text: string }[]>
  },
) {
  const models: RemoteModel[] = [
    { provider_id: "go", provider_name: "Go", model_id: "flash", name: "Flash", variants: ["low", "high"] },
    { provider_id: "go", provider_name: "Go", model_id: "pro", name: "Pro", variants: [] },
  ]
  const variants: Record<string, string | null> = {}
  let model: RemoteModelSelection | null = { provider_id: "go", model_id: "flash", variant: "high" }
  let binding: RemoteBinding = overrides?.binding?.() ?? {
    sessionID: "ses_1",
    title: "Test",
    directory: "/tmp/proj",
  }
  const calls = {
    prompts: [] as Array<{ sessionID: string; text: string; messageID: string }>,
    aborts: [] as string[],
    permissions: [] as Array<{ requestID: string; reply: string; sessionID: string | null }>,
    histories: [] as Array<{ sessionID: string; limit: number }>,
    statuses: [] as ConnectionStatus[],
    revoked: 0,
  }
  const hooks: RemoteConnectionHooks = {
    binding: () => binding,
    createSession: async () => {
      if (overrides?.createSession) {
        binding = await overrides.createSession()
        return binding
      }
      return { sessionID: "ses_2", title: "Created", directory: "/tmp/proj" }
    },
    prompt: async (input) => {
      calls.prompts.push(input)
    },
    abort: async (sessionID) => {
      calls.aborts.push(sessionID)
    },
    replyPermission: async (input) => {
      calls.permissions.push({ requestID: input.requestID, reply: input.reply, sessionID: input.sessionID })
    },
    history: async (sessionID, limit) => {
      calls.histories.push({ sessionID, limit })
      return overrides?.history ? overrides.history(sessionID, limit) : [{ role: "user", text: "earlier" }]
    },
    status: (status) => {
      calls.statuses.push(status)
    },
    revoked: () => {
      calls.revoked += 1
    },
    model: () => model,
    models: () => models,
    selectModel: (input) => {
      const info = models.find((item) => item.provider_id === input.providerID && item.model_id === input.modelID)
      if (!info) throw new Error(`Model ${input.providerID}/${input.modelID} is not available`)
      const key = `${input.providerID}/${input.modelID}`
      if (input.variant !== undefined) {
        if (input.variant !== null && !info.variants.includes(input.variant)) {
          throw new Error(`Variant ${input.variant} is not available for ${key}`)
        }
        variants[key] = input.variant
      }
      model = { provider_id: input.providerID, model_id: input.modelID, variant: variants[key] ?? null }
      return model
    },
  }
  const conn = new RemoteConnection({
    server: { base, token: "tok", device_id: "dev_1", label: "test" },
    host: "test-host",
    version: "1.2.3",
    hooks,
    timing: {
      pingInterval: 20_000,
      silenceLimit: 60_000,
      watchdogInterval: 5_000,
      changedInterval: 20,
      reconnectBaseDelay: 20,
      reconnectMaxDelay: 80,
    },
  })
  return {
    conn,
    calls,
    setBinding: (next: RemoteBinding) => (binding = next),
    setModel: (next: RemoteModelSelection) => {
      model = next
      conn.setModel(next)
    },
  }
}

test("sends hello and relays prompt, deltas, tools, permissions, done and changed", async () => {
  const server = fakeServer()
  const { conn, calls } = makeConnection(server.base)
  try {
    conn.start()
    const hello = await waitFor(
      () => server.frames.find((frame) => frame.type === "hello"),
      "hello frame",
    )
    expect(hello).toMatchObject({
      type: "hello",
      session_id: "ses_1",
      title: "Test",
      directory: "/tmp/proj",
      host: "test-host",
      version: "1.2.3",
    })

    server.send({ type: "prompt", id: "p1", text: "do it" })
    const prompt = await waitFor(() => calls.prompts[0], "prompt call")
    expect(prompt.sessionID).toBe("ses_1")
    expect(prompt.text).toBe("do it")
    expect(prompt.messageID.startsWith("msg")).toBe(true)

    conn.handleEvent(
      event("message.updated", {
        sessionID: "ses_1",
        info: { id: "asst_1", sessionID: "ses_1", role: "assistant", parentID: prompt.messageID },
      }),
    )
    conn.handleEvent(
      event("message.part.updated", {
        sessionID: "ses_1",
        part: {
          id: "prt_r",
          sessionID: "ses_1",
          messageID: "asst_1",
          type: "reasoning",
          text: "",
          time: { start: 1 },
        },
      }),
    )
    conn.handleEvent(
      event("message.part.delta", {
        sessionID: "ses_1",
        messageID: "asst_1",
        partID: "prt_r",
        field: "text",
        delta: "thinking",
      }),
    )
    conn.handleEvent(
      event("message.part.updated", {
        sessionID: "ses_1",
        part: { id: "prt_t", sessionID: "ses_1", messageID: "asst_1", type: "text", text: "" },
      }),
    )
    conn.handleEvent(
      event("message.part.delta", {
        sessionID: "ses_1",
        messageID: "asst_1",
        partID: "prt_t",
        field: "text",
        delta: "Hi",
      }),
    )
    conn.handleEvent(
      event("message.part.delta", {
        sessionID: "ses_1",
        messageID: "asst_1",
        partID: "prt_t",
        field: "text",
        delta: " there",
      }),
    )
    conn.handleEvent(
      event("message.part.updated", {
        sessionID: "ses_1",
        part: { id: "prt_t", sessionID: "ses_1", messageID: "asst_1", type: "text", text: "Hi there" },
      }),
    )
    conn.handleEvent(
      event("message.part.updated", {
        sessionID: "ses_1",
        part: {
          id: "prt_tool",
          sessionID: "ses_1",
          messageID: "asst_1",
          type: "tool",
          callID: "call_1",
          tool: "bash",
          state: { status: "running", input: {}, title: "run ls", time: { start: 1 } },
        },
      }),
    )
    conn.handleEvent(
      event("permission.asked", {
        id: "per_1",
        sessionID: "ses_1",
        permission: "bash",
        patterns: ["*"],
        metadata: { command: "echo hi" },
        always: ["*"],
      }),
    )
    conn.handleEvent(event("session.status", { sessionID: "ses_1", status: { type: "idle" } }))

    await waitFor(() => server.frames.find((frame) => frame.type === "done"), "done frame")
    const frames = server.frames.filter((frame) => frame.type !== "hello" && frame.type !== "model")
    expect(frames.map((frame) => frame.type)).toEqual([
      "delta",
      "delta",
      "delta",
      "tool",
      "permission",
      "done",
    ])
    expect(frames[0]).toMatchObject({ type: "delta", id: "p1", channel: "thinking", text: "thinking" })
    expect(frames[1]).toMatchObject({ type: "delta", id: "p1", channel: "answer", text: "Hi" })
    expect(frames[2]).toMatchObject({ type: "delta", id: "p1", channel: "answer", text: " there" })
    expect(frames[3]).toMatchObject({ type: "tool", id: "p1", name: "bash", title: "run ls", status: "running" })
    expect(frames[4]).toMatchObject({
      type: "permission",
      id: "p1",
      request_id: "per_1",
      title: "run a shell command",
      kind: "bash",
      detail: "echo hi",
    })

    conn.handleEvent(
      event("message.updated", {
        sessionID: "ses_1",
        info: { id: "msg_other", sessionID: "ses_1", role: "user" },
      }),
    )
    const changed = await waitFor(
      () => server.frames.find((frame) => frame.type === "changed"),
      "changed frame",
    )
    expect(changed).toEqual({ type: "changed", session_id: "ses_1" })
  } finally {
    conn.stop()
    server.stop()
  }
})

test("new session, history, permission replies and abort", async () => {
  const server = fakeServer()
  const { conn, calls, setBinding } = makeConnection(server.base, {
    history: async () => [
      { role: "user", text: "q" },
      { role: "assistant", text: "a" },
    ],
  })
  try {
    conn.start()
    await waitFor(() => server.frames.find((frame) => frame.type === "hello"), "hello")

    server.send({ type: "history", id: "h1", limit: 50 })
    const history = await waitFor(
      () => server.frames.find((frame) => frame.id === "h1"),
      "history frame",
    )
    expect(history).toEqual({
      type: "history",
      id: "h1",
      session_id: "ses_1",
      messages: [
        { role: "user", text: "q" },
        { role: "assistant", text: "a" },
      ],
    })
    expect(calls.histories).toEqual([{ sessionID: "ses_1", limit: 50 }])

    server.send({ type: "new_session" })
    const session = await waitFor(
      () => server.frames.find((frame) => frame.type === "session"),
      "session frame",
    )
    expect(session).toEqual({
      type: "session",
      session_id: "ses_2",
      title: "Created",
      directory: "/tmp/proj",
    })
    setBinding({ sessionID: "ses_2", title: "Created", directory: "/tmp/proj" })

    server.send({ type: "permission_reply", request_id: "per_9", reply: "always" })
    await waitFor(() => calls.permissions[0], "permission reply")
    expect(calls.permissions[0]).toEqual({ requestID: "per_9", reply: "always", sessionID: "ses_2" })

    server.send({ type: "prompt", id: "p9", text: "stop me" })
    await waitFor(() => calls.prompts[0], "prompt")
    server.send({ type: "abort", id: "p9" })
    const aborted = await waitFor(
      () => server.frames.find((frame) => frame.type === "error"),
      "abort error frame",
    )
    expect(calls.aborts).toEqual(["ses_2"])
    expect(aborted).toEqual({ type: "error", id: "p9", message: "Aborted" })
  } finally {
    conn.stop()
    server.stop()
  }
})

test("lists models and switches model and reasoning variant", async () => {
  const server = fakeServer()
  const { conn } = makeConnection(server.base)
  try {
    conn.start()
    await waitFor(() => server.frames.find((frame) => frame.type === "hello"), "hello")
    const initial = await waitFor(() => server.frames.find((frame) => frame.type === "model"), "initial model frame")
    expect(initial).toEqual({ type: "model", id: null, provider_id: "go", model_id: "flash", variant: "high" })

    server.send({ type: "models", id: "m1" })
    const list = await waitFor(() => server.frames.find((frame) => frame.id === "m1"), "models frame")
    expect(list).toEqual({
      type: "models",
      id: "m1",
      current: { provider_id: "go", model_id: "flash", variant: "high" },
      models: [
        { provider_id: "go", provider_name: "Go", model_id: "flash", name: "Flash", variants: ["low", "high"] },
        { provider_id: "go", provider_name: "Go", model_id: "pro", name: "Pro", variants: [] },
      ],
    })

    server.send({ type: "set_model", id: "s1", provider_id: "go", model_id: "flash", variant: "low" })
    const lowered = await waitFor(() => server.frames.find((frame) => frame.id === "s1"), "set_model reply")
    expect(lowered).toEqual({ type: "model", id: "s1", provider_id: "go", model_id: "flash", variant: "low" })

    server.send({ type: "set_model", id: "s2", provider_id: "go", model_id: "pro" })
    const switched = await waitFor(() => server.frames.find((frame) => frame.id === "s2"), "set_model reply")
    expect(switched).toEqual({ type: "model", id: "s2", provider_id: "go", model_id: "pro", variant: null })

    server.send({ type: "set_model", id: "s3", provider_id: "go", model_id: "missing" })
    const missing = await waitFor(() => server.frames.find((frame) => frame.id === "s3"), "set_model error")
    expect(missing).toEqual({ type: "error", id: "s3", message: "Model go/missing is not available" })

    server.send({ type: "set_model", id: "s4", provider_id: "go", model_id: "flash", variant: "max" })
    const badVariant = await waitFor(() => server.frames.find((frame) => frame.id === "s4"), "variant error")
    expect(badVariant).toEqual({ type: "error", id: "s4", message: "Variant max is not available for go/flash" })
  } finally {
    conn.stop()
    server.stop()
  }
})

test("pushes model changes made in the TUI once each", async () => {
  const server = fakeServer()
  const { conn, setModel } = makeConnection(server.base)
  try {
    conn.start()
    await waitFor(() => server.frames.find((frame) => frame.type === "model"), "initial model frame")
    setModel({ provider_id: "go", model_id: "flash", variant: "high" })
    setModel({ provider_id: "go", model_id: "pro", variant: null })
    setModel({ provider_id: "go", model_id: "pro", variant: null })
    await waitFor(
      () => (server.frames.filter((frame) => frame.type === "model").length >= 2 ? true : undefined),
      "pushed model frame",
    )
    await Bun.sleep(30)
    expect(server.frames.filter((frame) => frame.type === "model")).toEqual([
      { type: "model", id: null, provider_id: "go", model_id: "flash", variant: "high" },
      { type: "model", id: null, provider_id: "go", model_id: "pro", variant: null },
    ])
  } finally {
    conn.stop()
    server.stop()
  }
})

test("a prompt on the home screen creates and binds a session first", async () => {
  const server = fakeServer()
  const { conn, calls } = makeConnection(server.base, {
    binding: () => ({ sessionID: null, title: "", directory: "/tmp/proj" }),
    createSession: async () => ({ sessionID: "ses_new", title: "Fresh", directory: "/tmp/proj" }),
  })
  try {
    conn.start()
    await waitFor(() => server.frames.find((frame) => frame.type === "hello"), "hello")
    server.send({ type: "prompt", id: "p1", text: "start" })
    const session = await waitFor(
      () => server.frames.find((frame) => frame.type === "session"),
      "session frame",
    )
    expect(session).toEqual({
      type: "session",
      session_id: "ses_new",
      title: "Fresh",
      directory: "/tmp/proj",
    })
    const prompt = await waitFor(() => calls.prompts[0], "prompt")
    expect(prompt.sessionID).toBe("ses_new")
  } finally {
    conn.stop()
    server.stop()
  }
})

test("close 4401 and failed upgrades with a revoked token stop reconnecting", async () => {
  const revokedServer = fakeServer({ closeOnOpen: 4401 })
  const first = makeConnection(revokedServer.base)
  try {
    first.conn.start()
    await waitFor(() => revokedServer.frames.find((frame) => frame.type === "hello"), "hello")
    await waitFor(() => (first.calls.revoked > 0 ? true : undefined), "revoked")
    expect(first.calls.statuses).toContain("revoked")
    await Bun.sleep(120)
    expect(revokedServer.opens).toBe(1)
  } finally {
    first.conn.stop()
    revokedServer.stop()
  }

  const badServer = fakeServer({ rejectUpgrade: true, tokenStatus: 401 })
  const second = makeConnection(badServer.base)
  try {
    second.conn.start()
    await waitFor(() => (second.calls.revoked > 0 ? true : undefined), "revoked upgrade")
    expect(second.calls.statuses).toContain("revoked")
    await Bun.sleep(120)
    expect(badServer.opens).toBe(0)
  } finally {
    second.conn.stop()
    badServer.stop()
  }
})

test("reconnects with a valid token after an ordinary close", async () => {
  const server = fakeServer()
  const { conn, calls } = makeConnection(server.base)
  try {
    conn.start()
    await waitFor(() => server.frames.find((frame) => frame.type === "hello"), "hello")
    server.close(1000)
    await waitFor(() => (server.opens >= 2 ? true : undefined), "second connection")
    expect(calls.revoked).toBe(0)
    expect(calls.statuses).toContain("reconnecting")
    await waitFor(
      () => server.frames.filter((frame) => frame.type === "hello").length >= 2 || undefined,
      "second hello",
    )
  } finally {
    conn.stop()
    server.stop()
  }
})

test("claim and token check use the documented requests", async () => {
  const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
    requests.push({ url, method: init?.method ?? "GET", headers, body: init?.body ? String(init.body) : undefined })
    if (url.endsWith("/remote/claim")) return Response.json({ token: "t", device_id: "d" })
    return new Response(null, { status: 204 })
  }) as typeof fetch
  const result = await claimRemote("chat.example.com/base/abcd-efgh", {
    deviceName: "Box",
    remember: true,
    fetch: fakeFetch,
  })
  expect(result).toEqual({
    ok: true,
    server: {
      base: "https://chat.example.com/base",
      token: "t",
      device_id: "d",
      label: "chat.example.com",
    },
  })
  expect(requests[0]).toEqual({
    url: "https://chat.example.com/base/remote/claim",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "ABCDEFGH", device_name: "Box", remember: true }),
  })
  expect(await checkRemoteToken("https://chat.example.com", "t", fakeFetch)).toBe("valid")

  const denied = (async () =>
    Response.json({ error: "invalid or expired pairing code" }, { status: 401 })) as unknown as typeof fetch
  expect(await claimRemote("https://chat.example.com/ABCD-EFGH", { deviceName: "Box", remember: false, fetch: denied })).toEqual({
    ok: false,
    error: "invalid or expired pairing code",
  })
})
