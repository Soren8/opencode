import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Duration, Effect, Layer } from "effect"
import { Account } from "@/account/account"
import { DeviceCode, Login, PollDenied, PollPending, PollSuccess, UserCode, type PollResult } from "@/account/schema"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderAuth } from "@/provider/auth"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node])))
const go = ProviderV2.ID.make("opencode-go")

function setup(results: PollResult[]) {
  const servers: string[] = []
  const account = Layer.mock(Account.Service)({
    login: (server) =>
      Effect.sync(() => {
        servers.push(server)
        return new Login({
          code: DeviceCode.make("device"),
          user: UserCode.make("ABCD-1234"),
          url: "https://opencode.ai/console/device?user_code=ABCD-1234",
          server,
          expiry: Duration.seconds(5),
          interval: Duration.millis(1),
        })
      }),
    poll: () => Effect.sync(() => results.shift() ?? new PollDenied()),
  })
  return {
    servers,
    layer: LayerNode.compile(ProviderAuth.node, [
      [Account.node, account],
      [Config.node, TestConfig.layer()],
      [RuntimeFlags.node, RuntimeFlags.layer()],
    ]),
  }
}

it.instance("OpenCode providers offer account login before an API key", () =>
  Effect.gen(function* () {
    const methods = yield* ProviderAuth.use.methods().pipe(Effect.provide(setup([]).layer))
    for (const id of ["opencode", "opencode-go"]) {
      expect(methods[id]?.map((method) => method.type)).toEqual(["oauth", "api"])
    }
  }),
)

it.instance("account login waits for approval", () => {
  const { layer, servers } = setup([new PollPending(), new PollSuccess({ email: "a@example.com" })])
  return Effect.gen(function* () {
    const authorization = yield* ProviderAuth.use.authorize({ providerID: go, method: 0 })
    expect(authorization).toEqual({
      url: "https://opencode.ai/console/device?user_code=ABCD-1234",
      method: "auto",
      instructions: "Enter code: ABCD-1234",
    })
    yield* ProviderAuth.use.callback({ providerID: go, method: 0 })
    expect(servers).toEqual(["https://opencode.ai/console"])
  }).pipe(Effect.provide(layer))
})

it.instance("a refused account login fails and cannot be reused", () => {
  const { layer } = setup([new PollDenied()])
  return Effect.gen(function* () {
    yield* ProviderAuth.use.authorize({ providerID: go, method: 0 })
    const refused = yield* ProviderAuth.use.callback({ providerID: go, method: 0 }).pipe(Effect.flip)
    expect(refused._tag).toBe("ProviderAuthOauthCallbackFailed")
    const reused = yield* ProviderAuth.use.callback({ providerID: go, method: 0 }).pipe(Effect.flip)
    expect(reused._tag).toBe("ProviderAuthOauthMissing")
  }).pipe(Effect.provide(layer))
})
