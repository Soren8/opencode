import path from "node:path"
import { rmSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"

// The sandbox's opencode wrapper relaunches the TUI when it exits with this code.
export const RESTART_EXIT_CODE = 75

export function supervisedRestart(input: {
  dir: string | undefined
  busy(): boolean
  sessionID(): string | undefined
  remote(): string | undefined
  exit(): void
}) {
  const dir = input.dir
  if (!dir) return undefined
  const pidFile = path.join(dir, "pid")
  writeFileSync(pidFile, String(process.pid))
  let pending = false
  let done = false

  const check = () => {
    if (!pending || done || input.busy()) return
    done = true
    record(path.join(dir, "session"), input.sessionID())
    record(path.join(dir, "remote"), input.remote())
    process.exitCode = RESTART_EXIT_CODE
    input.exit()
  }
  const request = () => {
    pending = true
    check()
  }
  process.on("SIGUSR2", request)

  return {
    check,
    request,
    dispose() {
      process.off("SIGUSR2", request)
      rmSync(pidFile, { force: true })
    },
  }
}

export async function readRestore(dir: string | undefined) {
  if (!dir) return { sessionID: undefined, remote: undefined }
  const [sessionID, remote] = await Promise.all([take(path.join(dir, "session")), take(path.join(dir, "remote"))])
  return { sessionID, remote }
}

function record(file: string, value: string | undefined) {
  if (value) {
    writeFileSync(file, value)
    return
  }
  rmSync(file, { force: true })
}

async function take(file: string) {
  const value = await Bun.file(file)
    .text()
    .catch(() => "")
  await rm(file, { force: true })
  return value.trim() || undefined
}
