import { expect, test } from "bun:test"
import {
  formatHistory,
  labelFromBase,
  parsePairing,
  parseServerFrame,
  permissionDetails,
  remoteErrorMessage,
} from "../../src/remote-control/protocol"
import type { Part, PermissionRequest } from "@opencode-ai/sdk/v2"

test("parses pairing strings with and without a scheme and base path", () => {
  expect(parsePairing("https://dev.chat.example.com/K7QP-4M2X")).toEqual({
    base: "https://dev.chat.example.com",
    code: "K7QP4M2X",
  })
  expect(parsePairing("dev.chat.example.com/chat/k7qp4m2x")).toEqual({
    base: "https://dev.chat.example.com/chat",
    code: "K7QP4M2X",
  })
  expect(parsePairing("http://localhost:3000/base/abcd-efgh")).toEqual({
    base: "http://localhost:3000/base",
    code: "ABCDEFGH",
  })
})

test("rejects malformed pairing strings", () => {
  expect(parsePairing("")).toBeUndefined()
  expect(parsePairing("https://dev.chat.example.com/")).toBeUndefined()
  expect(parsePairing("no-slash-here")).toBeUndefined()
  expect(parsePairing("ftp://dev.chat.example.com/ABCD")).toBeUndefined()
  expect(labelFromBase("https://dev.chat.example.com/base")).toBe("dev.chat.example.com")
})

test("parses server frames and rejects malformed ones", () => {
  expect(parseServerFrame(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }))).toEqual({
    type: "prompt",
    id: "p1",
    text: "hi",
  })
  expect(parseServerFrame(JSON.stringify({ type: "permission_reply", request_id: "r1", reply: "once" }))).toEqual({
    type: "permission_reply",
    request_id: "r1",
    reply: "once",
  })
  expect(parseServerFrame(JSON.stringify({ type: "permission_reply", request_id: "r1", reply: "yes" }))).toBeUndefined()
  expect(parseServerFrame(JSON.stringify({ type: "history", id: "h1", limit: 50 }))).toEqual({
    type: "history",
    id: "h1",
    limit: 50,
  })
  expect(parseServerFrame(JSON.stringify({ type: "new_session" }))).toEqual({ type: "new_session" })
  expect(parseServerFrame("not json")).toBeUndefined()
})

test("parses model list and selection frames", () => {
  expect(parseServerFrame(JSON.stringify({ type: "models", id: "m1" }))).toEqual({ type: "models", id: "m1" })
  expect(
    parseServerFrame(
      JSON.stringify({ type: "set_model", id: "s1", provider_id: "opencode-go", model_id: "deepseek", variant: "low" }),
    ),
  ).toEqual({ type: "set_model", id: "s1", provider_id: "opencode-go", model_id: "deepseek", variant: "low" })
  expect(
    parseServerFrame(JSON.stringify({ type: "set_model", id: "s2", provider_id: "p", model_id: "m", variant: null })),
  ).toEqual({ type: "set_model", id: "s2", provider_id: "p", model_id: "m", variant: null })
  expect(parseServerFrame(JSON.stringify({ type: "set_model", id: "s3", provider_id: "p", model_id: "m" }))).toEqual({
    type: "set_model",
    id: "s3",
    provider_id: "p",
    model_id: "m",
  })
  expect(parseServerFrame(JSON.stringify({ type: "set_model", id: "s4", provider_id: "p" }))).toBeUndefined()
  expect(
    parseServerFrame(JSON.stringify({ type: "set_model", id: "s5", provider_id: "p", model_id: "m", variant: 3 })),
  ).toBeUndefined()
  expect(parseServerFrame(JSON.stringify({ type: "models" }))).toBeUndefined()
})

test("formats history with ordered assistant text and tool lines", () => {
  const parts = [
    { type: "reasoning", id: "r", sessionID: "s", messageID: "m", text: "hidden", time: { start: 1 } },
    { type: "text", id: "t1", sessionID: "s", messageID: "m", text: "First " },
    {
      type: "tool",
      id: "tool1",
      sessionID: "s",
      messageID: "m",
      callID: "c1",
      tool: "bash",
      state: { status: "completed", input: {}, output: "", title: "run tests", metadata: {}, time: { start: 1, end: 2 } },
    },
    { type: "text", id: "t2", sessionID: "s", messageID: "m", text: "Done." },
  ] as unknown as Part[]
  const messages = [
    {
      info: { role: "user" },
      parts: [
        { type: "text", id: "u1", sessionID: "s", messageID: "u", text: "Please check" },
        { type: "text", id: "u2", sessionID: "s", messageID: "u", text: "hidden", synthetic: true },
      ] as unknown as Part[],
    },
    { info: { role: "assistant" }, parts },
    {
      info: { role: "assistant" },
      parts: [
        { type: "reasoning", id: "r2", sessionID: "s", messageID: "m2", text: "only reasoning", time: { start: 1 } },
      ] as unknown as Part[],
    },
  ]
  expect(formatHistory(messages)).toEqual([
    { role: "user", text: "Please check" },
    { role: "assistant", text: "First \n› run tests\nDone." },
  ])
})

test("describes permission requests for the chat view", () => {
  const request = {
    id: "per_1",
    sessionID: "ses_1",
    permission: "bash",
    patterns: ["rm -rf *"],
    metadata: { command: "rm -rf tmp" },
    always: ["*"],
  } satisfies PermissionRequest
  expect(permissionDetails(request)).toEqual({
    title: "run a shell command",
    kind: "bash",
    detail: "rm -rf tmp",
  })
})

test("maps aborted errors to Aborted", () => {
  expect(remoteErrorMessage({ name: "MessageAbortedError", data: { message: "" } })).toBe("Aborted")
  expect(remoteErrorMessage({ name: "UnknownError", data: { message: "boom" } })).toBe("boom")
})
