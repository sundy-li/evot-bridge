import { isAbsolute } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { AcpClient, object, type ObjectValue } from './acp'
import { initialState, type ChatState, type Entry, type Workspace } from './protocol'

const text = (value: unknown, limit = 6000): string => typeof value === 'string' ? value.slice(0, limit) : ''
const message = (error: unknown): string => error instanceof Error ? error.message.slice(0, 2500) : 'Unexpected ACP error.'
const pretty = (value: unknown, limit = 2000): string => (JSON.stringify(value, null, 2) ?? '').slice(0, limit)

/** One explicitly selected local workspace at a time; all plugin panels share this controller. */
export class ChatController {
  state = initialState()
  private client: AcpClient | null = null
  private configId = ''
  private controlBusy = false
  private permissions = new Map<string, string | number>()
  private flushTimer?: ReturnType<typeof setTimeout>
  private cancelTimer?: ReturnType<typeof setTimeout>
  private saveQueue = Promise.resolve()

  constructor(private orca: OrcaWorkerApi) {}
  snapshot(): ChatState { return structuredClone(this.state) }

  async workspaces(): Promise<Workspace[]> {
    const result = await this.orca.host.call('workspace.list')
    // A Node worker runs on its Orca host. Never pretend remote paths execute there.
    return result.workspaces.filter(w => !w.hostId || w.hostId === 'local').map(w => ({ id: w.id, name: w.name, path: w.path }))
  }

  private bounded(): void {
    let budget = 26_000
    let bytes = 90_000 // Orca posts are capped by serialized bytes, not JS character count.
    const kept: Entry[] = []
    for (const entry of [...this.state.entries].reverse()) {
      if (kept.length >= 120 || budget <= 0) { this.state.trimmed = true; break }
      const clipped = entry.text.slice(-Math.min(6000, budget))
      if (clipped !== entry.text) this.state.trimmed = true
      const candidate = { ...entry, text: clipped }
      const cost = Buffer.byteLength(JSON.stringify(candidate)) + 1
      if (cost > bytes) { this.state.trimmed = true; break }
      kept.push(candidate)
      bytes -= cost
      budget -= clipped.length + (entry.title?.length ?? 0) + 120
    }
    this.state.entries = kept.reverse()
  }

  private emit(immediate = true): void {
    this.bounded()
    if (!immediate) {
      this.flushTimer ??= setTimeout(() => { this.flushTimer = undefined; this.emit() }, 180)
      return
    }
    clearTimeout(this.flushTimer); this.flushTimer = undefined
    this.state.revision++
    this.orca.panels.post('chat.changed', this.snapshot())
  }

  private save(): Promise<void> {
    if (!this.state.workspace || !this.state.sessionId) return this.saveQueue
    this.bounded()
    const key = `chat:${this.state.workspace.id}`
    const value = { version: 1, path: this.state.workspace.path, sessionId: this.state.sessionId, entries: structuredClone(this.state.entries), trimmed: this.state.trimmed }
    this.saveQueue = this.saveQueue.catch(() => {}).then(() => this.orca.storage.set(key, value)).catch(() => {
      this.state.error = 'Could not save the local transcript. Native evot session data is unaffected.'
      this.emit()
    })
    return this.saveQueue
  }

  private models(result: unknown): void {
    if (!object(result) || !Array.isArray(result.configOptions)) return
    const model = result.configOptions.find((v: unknown) => object(v) && v.category === 'model' && v.type === 'select')
    if (!object(model)) return
    const values: { value: string; label: string }[] = []
    const visit = (items: unknown[], depth = 0) => {
      if (depth > 8) return
      for (const item of items) {
        if (!object(item) || values.length >= 100) continue
        if (Array.isArray(item.options)) visit(item.options, depth + 1)
        else if (typeof item.value === 'string' && item.value.length <= 500) values.push({ value: item.value, label: text(item.name || item.value, 120) })
      }
    }
    if (Array.isArray(model.options)) visit(model.options)
    this.configId = text(model.id, 500)
    let bytes = 0
    this.state.models = values.filter(value => (bytes += Buffer.byteLength(JSON.stringify(value)) + 1) <= 24_000)
    this.state.model = text(model.currentValue, 500)
  }

  private notice(value: string): void { this.state.entries.push({ id: randomUUID(), role: 'notice', text: value }) }

  private notification(method: string, params: ObjectValue): void {
    if (method !== 'session/update' || params.sessionId !== this.state.sessionId || !object(params.update)) return
    const update = params.update
    const kind = update.sessionUpdate
    if (kind === 'config_option_update') { this.models(update); this.emit(); return }
    // Ignore stale turn updates, unadvertised resource types, and private reasoning chunks.
    if (!['running', 'stopping'].includes(this.state.phase)) return
    if (kind === 'agent_message_chunk' && object(update.content) && update.content.type === 'text') {
      const delta = text(update.content.text)
      const last = this.state.entries.at(-1)
      if (last?.role === 'assistant' && last.text.length + delta.length <= 6000) last.text += delta
      else this.state.entries.push({ id: randomUUID(), role: 'assistant', text: delta })
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = text(update.toolCallId, 500)
      if (!id) return
      let entry = this.state.entries.find(v => v.role === 'tool' && v.id === id)
      if (!entry) { entry = { id, role: 'tool', title: text(update.title, 500) || 'Tool', text: '' }; this.state.entries.push(entry) }
      if (update.title) entry.title = text(update.title, 500)
      if (update.status) entry.status = text(update.status, 100)
      if (update.rawInput !== undefined) entry.text = pretty(update.rawInput)
      if (Array.isArray(update.content)) entry.text = update.content.map((v: unknown) => object(v) && object(v.content) && v.content.type === 'text' ? text(v.content.text) : '').join('\n').slice(0, 6000)
    } else return
    this.emit(false)
  }

  private request(client: AcpClient, id: string | number, method: string, params: ObjectValue): void {
    if (method !== 'session/request_permission') { client.unsupported(id); return }
    if (params.sessionId !== this.state.sessionId || this.state.phase !== 'running' || this.permissions.size >= 8 || !Array.isArray(params.options)) {
      client.reply(id, { outcome: { outcome: 'cancelled' } }); return
    }
    const key = `${typeof id}:${id}`
    if (this.permissions.has(key)) return
    const options = params.options.filter((v: unknown) => object(v) && typeof v.optionId === 'string' && ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(v.kind)).slice(0, 8).map((v: ObjectValue) => ({ id: text(v.optionId, 500), name: text(v.name, 500), kind: text(v.kind, 50) }))
    if (!options.length) { client.reply(id, { outcome: { outcome: 'cancelled' } }); return }
    const tool = object(params.toolCall) ? params.toolCall : {}
    const permission = { id: key, title: text(tool.title, 500) || 'Tool permission', input: pretty(tool.rawInput), options }
    if (Buffer.byteLength(JSON.stringify([...this.state.permissions, permission])) > 48_000) {
      client.reply(id, { outcome: { outcome: 'cancelled' } }); return
    }
    this.permissions.set(key, id)
    this.state.permissions.push(permission)
    this.emit()
  }

  private assertReady(): AcpClient {
    if (this.controlBusy || !this.client || this.state.phase !== 'ready') throw new Error('Connect first and wait for the current operation to finish.')
    return this.client
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.controlBusy || ['running', 'stopping'].includes(this.state.phase)) throw new Error('Stop the current turn before changing the connection.')
    this.controlBusy = true
    try { return await operation() } finally { this.controlBusy = false }
  }

  private async detach(): Promise<void> {
    clearTimeout(this.cancelTimer); this.cancelTimer = undefined
    const client = this.client
    this.client = null
    this.permissions.clear(); this.state.permissions = []
    this.state.phase = 'disconnected'
    this.emit()
    await client?.close()
  }

  async connect(workspaceId: string, fresh = false): Promise<ChatState> {
    return this.exclusive(async () => {
      const workspace = (await this.workspaces()).find(w => w.id === workspaceId)
      if (!workspace || !isAbsolute(workspace.path)) throw new Error('Select a local Orca workspace. Remote workspaces are not supported.')
      const cwd = await realpath(workspace.path)
      if (!(await stat(cwd)).isDirectory()) throw new Error('Workspace path is not a directory.')
      await this.detach()
      this.state = { ...initialState(), revision: this.state.revision, workspace: { ...workspace, path: cwd }, phase: 'connecting' }
      this.configId = ''
      this.emit()
      try {
        const settings = await this.orca.settings.get()
        const command = text(settings.command, 4096) || 'evot-bridge'
        const args = ['acp']
        const envFile = text(settings.envFile, 4096)
        if (envFile) {
          if (!isAbsolute(envFile)) throw new Error('envFile must be an absolute path.')
          args.push('--env-file', envFile)
        }
        args.push('--permission', 'ask')
        const env = { ...process.env }
        // Remove terminal hooks even if the configured executable happens to be native evot.
        for (const key of Object.keys(env)) if (key === 'EVOT_SESSION_HOOK' || /^(EVOT_BRIDGE|EVOT_HERDR)_APP_/.test(key)) delete env[key]
        if (settings.evotPath) env.EVOT_BIN_PATH = text(settings.evotPath, 4096)
        const client = new AcpClient(command, args, { cwd, env,
          onNotification: (method, params) => { if (this.client === client) this.notification(method, params) },
          onRequest: (id, method, params) => { if (this.client === client) this.request(client, id, method, params) },
          onFailure: error => {
            if (this.client !== client) return
            this.state.error = message(error)
            this.notice('Connection interrupted. Reconnect to resume; a partially completed turn is not retried automatically.')
            void this.save()
            void this.detach()
          },
        })
        this.client = client
        const init = await client.request('initialize', { protocolVersion: 1, clientInfo: { name: 'evot-orca-chat', version: '0.1.0' }, clientCapabilities: {} })
        if (!object(init) || init.protocolVersion !== 1) throw new Error('This plugin requires ACP v1 support.')
        const saved: unknown = fresh ? null : await this.orca.storage.get(`chat:${workspace.id}`)
        if (object(saved) && saved.version === 1 && saved.path === cwd && typeof saved.sessionId === 'string') {
          // Never silently create a new session after an ambiguous resume failure.
          if (Array.isArray(saved.entries)) this.state.entries = saved.entries.filter((v: unknown) => object(v) && typeof v.id === 'string' && ['user', 'assistant', 'tool', 'notice'].includes(v.role) && typeof v.text === 'string').map((v: ObjectValue) => ({ id: text(v.id, 500), role: v.role as Entry['role'], text: text(v.text), ...(v.title ? { title: text(v.title, 500) } : {}), ...(v.status ? { status: text(v.status, 100) } : {}) }))
          this.state.trimmed = Boolean(saved.trimmed)
          const resumed = await client.request('session/resume', { sessionId: saved.sessionId, cwd, mcpServers: [] })
          this.state.sessionId = saved.sessionId
          this.models(resumed)
          this.notice('Resumed the evot session. The panel shows its locally saved transcript, not ACP history replay.')
        } else {
          const created = await client.request('session/new', { cwd, mcpServers: [] })
          if (!object(created) || typeof created.sessionId !== 'string') throw new Error('ACP did not return a session ID.')
          this.state.sessionId = created.sessionId
          this.models(created)
        }
        if (this.client !== client) throw new Error('Connection closed during setup.')
        this.state.phase = 'ready'
        this.emit()
        await this.save()
      } catch (error) {
        this.state.error = message(error)
        await this.detach()
      }
      return this.snapshot()
    })
  }

  async send(value: string): Promise<ChatState> {
    const client = this.assertReady()
    if (typeof value !== 'string' || !value.trim() || value.length > 16_000) throw new Error('Enter a message of 1–16000 characters.')
    this.state.phase = 'running'; this.state.error = ''
    this.state.entries.push({ id: randomUUID(), role: 'user', text: value })
    this.emit()
    // Persist the admission before starting. A reconnect never re-sends it.
    await this.save()
    if (this.client !== client) return this.snapshot()
    // Stop may arrive from another panel while transcript storage is pending.
    if (this.state.phase !== 'running') {
      clearTimeout(this.cancelTimer); this.cancelTimer = undefined
      this.notice('Generation stopped before submission.')
      this.state.phase = 'ready'; this.emit(); await this.save()
      return this.snapshot()
    }
    void client.request('session/prompt', { sessionId: this.state.sessionId, prompt: [{ type: 'text', text: value }] }, 0)
      .then(result => {
        if (this.client !== client) return
        if (result?.stopReason === 'cancelled') this.notice('Generation stopped.')
        else if (result?.stopReason && result.stopReason !== 'end_turn') this.notice(`Turn ended: ${text(result.stopReason, 100)}`)
      }).catch(error => { if (this.client === client) this.state.error = message(error) })
      .finally(() => {
        if (this.client !== client) return
        clearTimeout(this.cancelTimer); this.cancelTimer = undefined
        this.cancelPermissions(client)
        this.state.phase = 'ready'; this.emit(); void this.save()
      })
    return this.snapshot()
  }

  private cancelPermissions(client: AcpClient): void {
    for (const id of this.permissions.values()) {
      try { client.reply(id, { outcome: { outcome: 'cancelled' } }) } catch { /* Disconnected means deny. */ }
    }
    this.permissions.clear(); this.state.permissions = []
  }

  cancel(): ChatState {
    const client = this.client
    if (!client || !['running', 'stopping'].includes(this.state.phase)) return this.snapshot()
    if (this.state.phase === 'stopping') return this.snapshot()
    this.state.phase = 'stopping'
    this.cancelPermissions(client)
    client.notify('session/cancel', { sessionId: this.state.sessionId })
    this.cancelTimer = setTimeout(() => {
      if (this.client !== client) return
      this.state.error = 'Cancellation timed out. Disconnected; reconnect to resume.'
      void this.save()
      void this.detach()
    }, 5000)
    this.emit()
    return this.snapshot()
  }

  permission(id: string, option: string): ChatState {
    const permission = this.state.permissions.find(p => p.id === id)
    const rpcId = this.permissions.get(id)
    if (!this.client || this.state.phase !== 'running' || !permission || rpcId === undefined || !permission.options.some(v => v.id === option)) throw new Error('Permission is no longer pending, or the option is invalid.')
    this.client.reply(rpcId, { outcome: { outcome: 'selected', optionId: option } })
    this.permissions.delete(id)
    this.state.permissions = this.state.permissions.filter(p => p.id !== id)
    this.emit()
    return this.snapshot()
  }

  async model(value: string): Promise<ChatState> {
    const client = this.assertReady()
    if (!this.configId || !this.state.models.some(v => v.value === value)) throw new Error('Select an advertised model.')
    return this.exclusive(async () => {
      this.models(await client.request('session/set_config_option', { sessionId: this.state.sessionId, configId: this.configId, value }))
      this.emit(); return this.snapshot()
    })
  }

  async disconnect(): Promise<ChatState> {
    return this.exclusive(async () => { await this.detach(); await this.save(); return this.snapshot() })
  }

  async dispose(): Promise<void> {
    clearTimeout(this.flushTimer)
    if (['running', 'stopping'].includes(this.state.phase)) this.notice('Plugin stopped during a turn. Reconnect to resume; the turn was not retried.')
    await this.detach(); await this.save()
  }
}

let controller: ChatController | undefined
export default function activate(orca: OrcaWorkerApi): void {
  const chat = controller = new ChatController(orca)
  orca.panels.handle('chat.state', () => chat.snapshot())
  orca.panels.handle('chat.workspaces', () => chat.workspaces())
  orca.panels.handle('chat.connect', ({ workspaceId, fresh }) => chat.connect(workspaceId, fresh))
  orca.panels.handle('chat.disconnect', () => chat.disconnect())
  orca.panels.handle('chat.send', ({ text }) => chat.send(text))
  orca.panels.handle('chat.cancel', () => chat.cancel())
  orca.panels.handle('chat.model', ({ value }) => chat.model(value))
  orca.panels.handle('chat.permission', ({ id, option }) => chat.permission(id, option))
}
export async function deactivate(): Promise<void> { const chat = controller; controller = undefined; await chat?.dispose() }
