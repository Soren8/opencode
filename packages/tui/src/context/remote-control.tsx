import { batch, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import os from "node:os"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { createSimpleContext } from "./helper"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useRoute } from "./route"
import { useProject } from "./project"
import { useLocal } from "./local"
import { useEvent } from "./event"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { formatHistory, type RemoteModelSelection, type RemoteServer } from "../remote-control/protocol"
import { loadServers, remoteControlFile, saveServers } from "../remote-control/store"
import { readRestore } from "../supervisor"
import {
  claimRemote,
  type ConnectionStatus,
  type RemoteBinding,
  RemoteConnection,
} from "../remote-control/connection"

export const { context: RemoteControlContext, use: useRemoteControl, provider: RemoteControlProvider } =
  createSimpleContext({
    name: "RemoteControl",
    init: () => {
      const sdk = useSDK()
      const sync = useSync()
      const route = useRoute()
      const project = useProject()
      const local = useLocal()
      const event = useEvent()
      const toast = useToast()
      const file = remoteControlFile(Global.Path.data)
      const [servers, setServers] = createSignal<RemoteServer[]>([])
      const [active, setActive] = createSignal<RemoteServer>()
      const [status, setStatus] = createSignal<ConnectionStatus>("disconnected")
      const [detail, setDetail] = createSignal<string>()
      let connection: RemoteConnection | undefined
      let createdBinding: RemoteBinding | undefined

      void loadServers(file)
        .then(async (list) => {
          setServers(list)
          // After a supervised restart, rejoin the remote that was active before it.
          const restore = await readRestore(process.env.OPENCODE_SUPERVISOR_DIR)
          const server = list.find((item) => item.base === restore.remote)
          if (server && !connection) openConnection(server)
        })
        .catch(() => undefined)

      function currentDirectory() {
        const instance = project.instance.path()
        return sync.path.directory || instance.directory || sdk.directory || process.cwd()
      }

      function binding(): RemoteBinding {
        const sessionID = route.data.type === "session" ? route.data.sessionID : null
        const session = sessionID ? sync.session.get(sessionID) : undefined
        const fallback = sessionID && createdBinding?.sessionID === sessionID ? createdBinding : undefined
        return {
          sessionID,
          title: session?.title ?? fallback?.title ?? "",
          directory: session?.directory ?? fallback?.directory ?? currentDirectory(),
        }
      }

      async function createSession() {
        const agent = local.agent.current()
        const model = local.model.current()
        if (!agent) throw new Error("No agent selected")
        if (!model) throw new Error("No model selected")
        const result = await sdk.client.session.create({
          workspace: project.workspace.current(),
          agent: agent.name,
          model: {
            providerID: model.providerID,
            id: model.modelID,
            variant: local.model.variant.current(),
          },
        })
        if (result.error || !result.data) throw new Error(errorMessage(result.error ?? "Failed to create session"))
        const session = result.data
        const next: RemoteBinding = {
          sessionID: session.id,
          title: session.title,
          directory: session.directory,
        }
        createdBinding = next
        route.navigate({ type: "session", sessionID: session.id })
        return next
      }

      async function prompt(input: { sessionID: string; text: string; messageID: string }) {
        const agent = local.agent.current()
        const model = local.model.current()
        if (!agent) throw new Error("No agent selected")
        if (!model) throw new Error("No model selected")
        await sdk.client.session.promptAsync(
          {
            sessionID: input.sessionID,
            messageID: input.messageID,
            agent: agent.name,
            model: { providerID: model.providerID, modelID: model.modelID },
            variant: local.model.variant.current(),
            parts: [{ type: "text", text: input.text }],
          },
          { throwOnError: true },
        )
      }

      async function abort(sessionID: string) {
        await sdk.client.session.abort({ sessionID })
      }

      async function replyPermission(input: {
        requestID: string
        reply: "once" | "always" | "reject"
        sessionID: string | null
      }) {
        const session = input.sessionID ? sync.session.get(input.sessionID) : undefined
        await sdk.client.permission.reply({
          requestID: input.requestID,
          reply: input.reply,
          directory: session?.directory,
          workspace: session?.workspaceID ?? project.workspace.current(),
        })
      }

      async function history(sessionID: string, limit: number) {
        const result = await sdk.client.session.messages({ sessionID, limit })
        return formatHistory(result.data ?? [])
      }

      function model(): RemoteModelSelection | null {
        const current = local.model.current()
        if (!current) return null
        return {
          provider_id: current.providerID,
          model_id: current.modelID,
          variant: local.model.variant.current() ?? null,
        }
      }

      function models() {
        return sync.data.provider.flatMap((provider) =>
          Object.entries(provider.models)
            .filter(([, info]) => info.status !== "deprecated")
            .map(([id, info]) => ({
              provider_id: provider.id,
              provider_name: provider.name,
              model_id: id,
              name: info.name,
              variants: Object.keys(info.variants ?? {}),
            })),
        )
      }

      function selectModel(input: { providerID: string; modelID: string; variant?: string | null }) {
        const key = `${input.providerID}/${input.modelID}`
        const info = sync.data.provider.find((provider) => provider.id === input.providerID)?.models[input.modelID]
        if (!info || info.status === "deprecated") throw new Error(`Model ${key} is not available`)
        if (typeof input.variant === "string" && !Object.keys(info.variants ?? {}).includes(input.variant)) {
          throw new Error(`Variant ${input.variant} is not available for ${key}`)
        }
        if (!local.agent.current()) throw new Error("No agent selected")
        batch(() => {
          local.model.set({ providerID: input.providerID, modelID: input.modelID }, { recent: true })
          if (input.variant !== undefined) local.model.variant.set(input.variant ?? undefined)
        })
        const selected = model()
        if (!selected || selected.provider_id !== input.providerID || selected.model_id !== input.modelID) {
          throw new Error(`Could not switch to ${key}`)
        }
        return selected
      }

      function stopConnection() {
        const current = connection
        connection = undefined
        current?.stop()
      }

      function handleRevoked(server: RemoteServer) {
        const next = servers().filter((item) => !(item.base === server.base && item.token === server.token))
        if (next.length !== servers().length) {
          setServers(next)
          void saveServers(file, next).catch(() => undefined)
        }
        connection = undefined
        setActive(undefined)
        toast.show({
          title: "Remote control",
          message: `Remote control was revoked for ${server.label}. Pair again to reconnect.`,
          variant: "warning",
          duration: 8000,
        })
      }

      function openConnection(server: RemoteServer) {
        stopConnection()
        let self: RemoteConnection | undefined
        self = new RemoteConnection({
          server,
          host: os.hostname() || "OpenCode",
          version: InstallationVersion,
          timing: {},
          hooks: {
            binding,
            createSession,
            prompt,
            abort,
            replyPermission,
            history,
            status(nextStatus, nextDetail) {
              if (connection !== self) return
              batch(() => {
                setStatus(nextStatus)
                setDetail(nextDetail)
              })
            },
            revoked(revokedServer) {
              if (connection !== self) return
              handleRevoked(revokedServer)
            },
            model,
            models,
            selectModel,
          },
        })
        connection = self
        setActive(server)
        self.start()
      }

      function connect(server: RemoteServer) {
        openConnection(server)
      }

      function disconnect() {
        stopConnection()
        setActive(undefined)
        setStatus("disconnected")
        setDetail(undefined)
        toast.show({ message: "Remote control disconnected", variant: "info", duration: 3000 })
      }

      async function pair(input: string, remember = true) {
        const result = await claimRemote(input, {
          deviceName: os.hostname() || "OpenCode",
          remember,
        })
        if (!result.ok) return result.error
        const server = result.server
        if (remember) {
          const next = [...servers().filter((item) => item.base !== server.base), server]
          setServers(next)
          await saveServers(file, next).catch((error) => {
            toast.show({
              variant: "warning",
              message: `Paired, but could not remember ${server.label}: ${errorMessage(error)}`,
            })
          })
        }
        openConnection(server)
        toast.show({ message: `Paired with ${server.label}`, variant: "success", duration: 3000 })
        return undefined
      }

      async function forget(server: RemoteServer) {
        const next = servers().filter((item) => !(item.base === server.base && item.token === server.token))
        if (next.length !== servers().length) {
          setServers(next)
          await saveServers(file, next)
        }
        const current = active()
        if (current && current.base === server.base && current.token === server.token) {
          stopConnection()
          setActive(undefined)
          setStatus("disconnected")
          setDetail(undefined)
        }
        toast.show({ message: `Forgot ${server.label}`, variant: "info", duration: 3000 })
      }

      onMount(() => {
        const unsubscribe = event.subscribe((evt) => {
          connection?.handleEvent(evt)
        })
        onCleanup(unsubscribe)
      })

      createEffect(() => {
        connection?.setBinding(binding())
      })

      createEffect(() => {
        connection?.setModel(model())
      })

      onCleanup(() => {
        stopConnection()
      })

      return {
        servers,
        active,
        status,
        detail,
        pair,
        connect,
        disconnect,
        forget,
      }
    },
  })
