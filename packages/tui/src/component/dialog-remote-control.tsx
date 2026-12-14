import { createMemo, createSignal, Show } from "solid-js"
import { useRemoteControl } from "../context/remote-control"
import { useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useTheme } from "../context/theme"
import { useToast } from "../ui/toast"
import type { ConnectionStatus } from "../remote-control/connection"
import type { RemoteServer } from "../remote-control/protocol"

type RemoteControlOption =
  | { type: "server"; server: RemoteServer }
  | { type: "disconnect" }
  | { type: "pair" }
  | { type: "forget" }

function statusLabel(status: ConnectionStatus) {
  if (status === "connecting") return "connecting…"
  if (status === "connected") return "connected"
  if (status === "reconnecting") return "reconnecting…"
  if (status === "revoked") return "revoked"
  return "disconnected"
}

export function DialogRemoteControl() {
  const remote = useRemoteControl()
  const dialog = useDialog()

  const options = createMemo((): DialogSelectOption<RemoteControlOption>[] => {
    const active = remote.active()
    const status = remote.status()
    const servers = remote.servers()
    return [
      ...servers.map((server) => {
        const current = active?.base === server.base && active?.token === server.token
        return {
          title: server.label,
          value: { type: "server" as const, server },
          description: current ? `${server.base} · ${statusLabel(status)}` : server.base,
          category: "Servers",
          footer: current ? statusLabel(status) : undefined,
          onSelect: () => {
            remote.connect(server)
            dialog.clear()
          },
        }
      }),
      ...(active
        ? [
            {
              title: `Disconnect ${active.label}`,
              value: { type: "disconnect" as const },
              description: "Stop mirroring the current session",
              category: "Connection",
              onSelect: () => {
                remote.disconnect()
                dialog.clear()
              },
            },
          ]
        : []),
      {
        title: "Pair with a code…",
        value: { type: "pair" as const },
        description: "Enter a pairing string from the chat web UI",
        category: "Pair",
        onSelect: () => {
          dialog.replace(() => <DialogRemoteControlPair />)
        },
      },
      ...(servers.length > 0
        ? [
            {
              title: "Forget a server…",
              value: { type: "forget" as const },
              description: "Remove a remembered remote server",
              category: "Pair",
              onSelect: () => {
                dialog.replace(() => <DialogRemoteControlForget />)
              },
            },
          ]
        : []),
    ]
  })

  return <DialogSelect title="Remote control" options={options()} />
}

function DialogRemoteControlPair() {
  const remote = useRemoteControl()
  const dialog = useDialog()
  const toast = useToast()
  const { theme } = useTheme()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  return (
    <DialogPrompt
      title="Pair remote control"
      placeholder="https://chat.example.com/ABCD-EFGH"
      busy={busy()}
      busyText="Pairing…"
      description={() => (
        <box gap={0}>
          <text fg={theme.textMuted}>Enter the pairing string shown by Connect OpenCode in the chat web UI.</text>
          <Show when={error()}>
            <text fg={theme.error}>{error()}</text>
          </Show>
        </box>
      )}
      onConfirm={async (value) => {
        if (busy()) return
        if (!value.trim()) {
          setError("Enter a pairing string")
          return
        }
        setBusy(true)
        setError(undefined)
        const failure = await remote.pair(value)
        setBusy(false)
        if (failure) {
          setError(failure)
          toast.show({ variant: "error", message: failure })
          return
        }
        dialog.clear()
      }}
      onCancel={() => dialog.clear()}
    />
  )
}

function DialogRemoteControlForget() {
  const remote = useRemoteControl()
  const dialog = useDialog()

  const options = createMemo(() =>
    remote.servers().map((server) => ({
      title: server.label,
      description: server.base,
      category: "Servers",
      value: server,
      onSelect: () => {
        void remote.forget(server).then(() => {
          dialog.replace(() => <DialogRemoteControl />)
        })
      },
    })),
  )

  return <DialogSelect title="Forget remote server" options={options()} />
}
