import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/fixture"
import { RESTART_EXIT_CODE, readRestore, supervisedRestart } from "../src/supervisor"

const exitCode = process.exitCode

afterEach(() => {
  process.exitCode = exitCode
})

test("is inactive without a supervisor directory", () => {
  expect(
    supervisedRestart({ dir: undefined, busy: () => false, sessionID: () => "ses_1", remote: () => undefined, exit() {} }),
  ).toBeUndefined()
})

test("registers its pid, waits for idle sessions, then records state and exits for restart", async () => {
  await using dir = await tmpdir()
  let busy = true
  let exits = 0
  const restart = supervisedRestart({
    dir: dir.path,
    busy: () => busy,
    sessionID: () => "ses_1",
    remote: () => "https://chat.example.com",
    exit: () => {
      exits += 1
    },
  })
  try {
    expect(await Bun.file(path.join(dir.path, "pid")).text()).toBe(String(process.pid))

    process.kill(process.pid, "SIGUSR2")
    await Bun.sleep(20)
    expect(exits).toBe(0)

    busy = false
    restart!.check()
    expect(exits).toBe(1)
    expect(process.exitCode).toBe(RESTART_EXIT_CODE)
    expect(await readRestore(dir.path)).toEqual({ sessionID: "ses_1", remote: "https://chat.example.com" })

    restart!.check()
    expect(exits).toBe(1)
  } finally {
    restart?.dispose()
  }
  expect(await Bun.file(path.join(dir.path, "pid")).exists()).toBe(false)
})

test("restarts immediately when idle and clears stale restore state", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "remote"), "https://old.example.com")
  let exits = 0
  const restart = supervisedRestart({
    dir: dir.path,
    busy: () => false,
    sessionID: () => undefined,
    remote: () => undefined,
    exit: () => {
      exits += 1
    },
  })
  try {
    restart!.request()
    expect(exits).toBe(1)
    expect(await readRestore(dir.path)).toEqual({ sessionID: undefined, remote: undefined })
  } finally {
    restart?.dispose()
  }
})

test("reads restore state once", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "session"), "ses_9\n")
  await Bun.write(path.join(dir.path, "remote"), "https://chat.example.com\n")
  expect(await readRestore(dir.path)).toEqual({ sessionID: "ses_9", remote: "https://chat.example.com" })
  expect(await readRestore(dir.path)).toEqual({ sessionID: undefined, remote: undefined })
  expect(await readRestore(undefined)).toEqual({ sessionID: undefined, remote: undefined })
})
