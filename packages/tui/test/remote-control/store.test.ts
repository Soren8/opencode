import { expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { loadServers, remoteControlFile, saveServers } from "../../src/remote-control/store"

test("round-trips remembered servers with owner-only permissions", async () => {
  await using dir = await tmpdir()
  const file = remoteControlFile(dir.path)
  const servers = [
    { base: "https://chat.example.com", token: "tok", device_id: "dev_1", label: "chat.example.com" },
  ]
  await saveServers(file, servers)
  expect(await loadServers(file)).toEqual(servers)
  const info = await stat(file)
  expect(info.mode & 0o777).toBe(0o600)
})

test("ignores missing and malformed remembered servers", async () => {
  await using dir = await tmpdir()
  const file = remoteControlFile(dir.path)
  expect(await loadServers(file)).toEqual([])
  await Bun.write(
    file,
    JSON.stringify([
      { base: "https://chat.example.com", token: "tok", device_id: "dev_1" },
      { base: "", token: "tok", device_id: "dev_2", label: "bad" },
      { base: "https://other.example.com", token: "tok2", device_id: "dev_3", label: "Other" },
    ]),
  )
  expect(await loadServers(file)).toEqual([
    { base: "https://chat.example.com", token: "tok", device_id: "dev_1", label: "chat.example.com" },
    { base: "https://other.example.com", token: "tok2", device_id: "dev_3", label: "Other" },
  ])
})
