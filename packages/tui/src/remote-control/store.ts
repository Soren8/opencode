import path from "node:path"
import { chmod, mkdir, rename, rm } from "node:fs/promises"
import { labelFromBase, type RemoteServer } from "./protocol"
import { isRecord } from "../util/record"

export const REMOTE_CONTROL_FILE = "remote-control.json"

export function remoteControlFile(dataDir: string) {
  return path.join(dataDir, REMOTE_CONTROL_FILE)
}

function toServer(value: unknown): RemoteServer | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.base !== "string" ||
    !value.base ||
    typeof value.token !== "string" ||
    !value.token ||
    typeof value.device_id !== "string" ||
    !value.device_id
  ) {
    return undefined
  }
  const label = typeof value.label === "string" && value.label ? value.label : labelFromBase(value.base)
  return { base: value.base, token: value.token, device_id: value.device_id, label }
}

export async function loadServers(file: string): Promise<RemoteServer[]> {
  try {
    const raw: unknown = await Bun.file(file).json()
    const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.servers) ? raw.servers : []
    return list.flatMap((item) => {
      const server = toServer(item)
      return server ? [server] : []
    })
  } catch {
    return []
  }
}

export async function saveServers(file: string, servers: RemoteServer[]) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await Bun.write(temporary, JSON.stringify(servers, null, 2))
    await chmod(temporary, 0o600)
    await rename(temporary, file)
    await chmod(file, 0o600)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
