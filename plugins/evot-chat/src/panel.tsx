import {
  atom, Badge, Box, Button, Callout, Checkbox, CodeView, Collapsible, EmptyState, Heading,
  Markdown, plugin, read, Row, Select, set, Stack, Text, Textarea, type PanelContext,
} from 'orca'
import { initialState, type ChatState, type Workspace } from './protocol'

const state = atom<ChatState>(initialState())
const workspaces = atom<Workspace[]>([])
const selected = atom('selected-workspace', '', { persist: 'plugin' })
const draft = atom('message-draft', '', { persist: 'workspace' })
const busy = atom(false)
const error = atom('')
const fresh = atom(false)

function accept(next: ChatState): void {
  if (next.revision >= read(state).revision) set(state, next)
}
async function action(fn: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  set(busy, true); set(error, '')
  try { await fn() } catch (e) { set(error, e instanceof Error ? e.message : 'Operation failed.') }
  finally { set(busy, false) }
}
async function refresh(): Promise<void> { set(workspaces, await plugin.request('chat.workspaces')) }
async function send(): Promise<void> {
  const value = read(draft)
  await action(async () => {
    accept(await plugin.request('chat.send', { text: value }))
    if (read(draft) === value) set(draft, '')
  })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('chat.changed', accept))
  void action(async () => {
    accept(await plugin.request('chat.state'))
    await refresh()
  })
}

export default function Panel() {
  const chat = read(state)
  const pending = read(busy)
  const connected = chat.phase !== 'disconnected'
  const running = chat.phase === 'running' || chat.phase === 'stopping'
  const choices = read(workspaces)
  const target = choices.find(w => w.id === read(selected))
  return (
    <Box direction="column" height="100%" minHeight={0} gap="md" padding="sm">
      <Row justify="between" align="center">
        <Heading level={1}>evot Chat</Heading>
        <Badge tone={running ? 'accent' : chat.phase === 'ready' ? 'success' : 'neutral'}>
          {chat.phase === 'ready' ? 'Connected' : chat.phase === 'running' ? 'Working' : chat.phase === 'stopping' ? 'Stopping' : chat.phase === 'connecting' ? 'Connecting' : 'ACP · Local'}
        </Badge>
      </Row>
      {!connected ? <Stack gap="sm">
        <Select label="Local workspace" value={read(selected)} placeholder="Choose a local workspace"
          options={choices.map(w => ({ value: w.id, label: `${w.name} — ${w.path}` }))}
          disabled={pending} onChange={value => set(selected, value)} />
        <Checkbox label="Start a new conversation" description="Replaces this workspace's panel transcript. The previous native evot session is not deleted."
          checked={read(fresh)} disabled={pending} onChange={value => set(fresh, value)} />
        <Row gap="sm">
          <Button icon="plug" disabled={pending || !target} onPress={() => action(async () => {
            accept(await plugin.request('chat.connect', { workspaceId: read(selected), fresh: read(fresh) }, { timeoutMs: 90_000 }))
            set(fresh, false)
          })}>Connect / Resume</Button>
          <Button variant="ghost" icon="refresh" disabled={pending} onPress={() => action(refresh)}>Refresh</Button>
        </Row>
      </Stack> : <Stack gap="xs">
        <Row justify="between" gap="sm">
          <Text weight="medium" truncate>{chat.workspace?.name ?? 'Workspace'}</Text>
          <Button size="sm" variant="ghost" disabled={pending || running || chat.phase === 'connecting'} onPress={() => action(async () => { accept(await plugin.request('chat.disconnect')) })}>Disconnect</Button>
        </Row>
        <Text size="xs" muted>{chat.workspace?.path ?? ''}</Text>
        {chat.models.length ? <Select label="Model" value={chat.model} options={chat.models}
          disabled={pending || chat.phase !== 'ready'} onChange={value => action(async () => { accept(await plugin.request('chat.model', { value })) })} /> : null}
      </Stack>}
      {(read(error) || chat.error) ? <Callout tone="danger" title="Connection / request error"><Text>{read(error) || chat.error}</Text></Callout> : null}
      <Box direction="column" grow minHeight={0} scroll="y" gap="md">
        {!chat.entries.length ? <EmptyState icon="bot" title="Your workspace, in conversation"
          description="Connect to evot over ACP. Messages and tool results appear here — no terminal, no copied credentials." /> : null}
        {chat.trimmed ? <Text size="xs" muted>Showing a bounded recent transcript. Full conversation data stays in evot.</Text> : null}
        {chat.entries.map(entry => entry.role === 'tool' ? <Collapsible key={entry.id} title={entry.title || 'Tool'} description={entry.status || 'pending'}>
          <CodeView code={entry.text} label="Tool input or output" wrap maxHeight="sm" />
        </Collapsible> : entry.role === 'notice' ? <Text key={entry.id} muted size="xs">{entry.text}</Text> : <Box key={entry.id} direction="column" gap="xs" padding="sm" radius="md" background={entry.role === 'user' ? 'muted' : 'none'}>
          <Text size="xs" weight="semibold" muted>{entry.role === 'user' ? 'YOU' : 'EVOT'}</Text>
          {entry.role === 'user' ? <Text>{entry.text}</Text> : <Markdown content={entry.text} />}
        </Box>)}
      </Box>
      {chat.permissions.length ? <Box direction="column" maxHeight="40%" scroll="y" gap="sm">
        {chat.permissions.map(permission => <Callout key={permission.id} tone="warning" title="Tool approval required">
          <Stack gap="sm">
            <Text weight="medium">{permission.title}</Text>
            <Collapsible title="Inspect arguments"><CodeView code={permission.input} language="json" label="Tool arguments" wrap maxHeight="sm" /></Collapsible>
            <Row gap="xs" wrap>{permission.options.map(option => <Button key={option.id} size="sm"
              variant={option.kind === 'allow_once' ? 'solid' : 'outline'}
              tone={option.kind.startsWith('reject') ? 'danger' : 'neutral'} disabled={pending}
              onPress={() => action(async () => { accept(await plugin.request('chat.permission', { id: permission.id, option: option.id })) })}>
              {option.name}
            </Button>)}</Row>
          </Stack>
        </Callout>)}
      </Box> : null}
      <Stack gap="sm">
        <Textarea label="Message evot" value={read(draft)} rows={3} maxLength={16_000}
          placeholder="Ask about this workspace…" disabled={chat.phase !== 'ready' && !running}
          onChange={value => set(draft, value)} />
        <Row justify="between" align="center" gap="sm">
          <Text muted size="xs">ACP · Tool approval enabled</Text>
          {running ? <Button icon="stop" tone="danger" variant="outline" disabled={pending || chat.phase === 'stopping'}
            onPress={() => action(async () => { accept(await plugin.request('chat.cancel')) })}>Stop</Button>
            : <Button icon="play" disabled={pending || chat.phase !== 'ready' || !read(draft).trim()} onPress={send}>Send</Button>}
        </Row>
        <Text muted size="xs">Enter inserts a newline. Use Send to submit.</Text>
      </Stack>
    </Box>
  )
}
