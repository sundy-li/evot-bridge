import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export type ObjectValue = Record<string, any>
export const object = (value: unknown): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value)
const MAX_FRAME = 1024 * 1024

/** A bounded JSON-RPC stdio client. Never uses a shell or grants client file/terminal access. */
export class AcpClient {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> }>()
  private sequence = 0
  private buffer = Buffer.alloc(0)
  private failure?: Error
  private ended = false
  private closed: Promise<void>
  private closing?: Promise<void>
  private exitHook = () => this.kill('SIGTERM')
  private fail: (error: Error) => void

  constructor(command: string, args: string[], options: {
    cwd: string; env: NodeJS.ProcessEnv
    onNotification(method: string, params: ObjectValue): void
    onRequest(id: string | number, method: string, params: ObjectValue): void
    onFailure(error: Error): void
  }) {
    this.child = spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    this.closed = new Promise(resolve => this.child.once('close', () => { this.ended = true; resolve() }))
    process.once('exit', this.exitHook)
    const fail = this.fail = (error: Error) => {
      if (this.failure) return
      this.failure = error
      for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error) }
      this.pending.clear()
      options.onFailure(error)
      void this.close()
    }
    this.child.once('exit', () => {
      this.ended = true
      // A wrapper may exit while a descendant still owns its pipes. Fence immediately;
      // close() can still terminate the POSIX process group after the leader exits.
      if (!this.failure) fail(new Error('ACP process disconnected. Reconnect to resume; the last turn may be incomplete.'))
    })
    this.child.once('error', () => fail(new Error(`Cannot start ${command}. Check plugin Settings → executable paths.`)))
    this.child.once('close', () => {
      process.removeListener('exit', this.exitHook)
      fail(new Error('ACP process disconnected. Reconnect to resume; the last turn may be incomplete.'))
    })
    this.child.stdin.on('error', () => fail(new Error('ACP input closed unexpectedly.')))
    this.child.stdout.on('error', () => fail(new Error('ACP output closed unexpectedly.')))
    // Drain diagnostics without logging credentials or unbounded stderr to Orca.
    this.child.stderr.on('data', () => {})
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.failure) return
      this.buffer = Buffer.concat([this.buffer, chunk])
      let newline: number
      while ((newline = this.buffer.indexOf(10)) !== -1) {
        if (newline > MAX_FRAME) { fail(new Error('ACP frame exceeds 1 MiB.')); return }
        const line = this.buffer.subarray(0, newline).toString('utf8')
        this.buffer = this.buffer.subarray(newline + 1)
        if (!line.trim()) continue
        try {
          const frame: unknown = JSON.parse(line)
          if (!object(frame) || frame.jsonrpc !== '2.0') throw new Error('Invalid ACP JSON-RPC output.')
          if (typeof frame.method === 'string') {
            const params = object(frame.params) ? frame.params : {}
            if (typeof frame.id === 'number' || typeof frame.id === 'string') options.onRequest(frame.id, frame.method, params)
            else options.onNotification(frame.method, params)
          } else {
            const waiter = this.pending.get(frame.id)
            if (!waiter) continue
            this.pending.delete(frame.id)
            clearTimeout(waiter.timer)
            if (object(frame.error)) waiter.reject(new Error(`ACP ${frame.error.code}: ${String(frame.error.message ?? 'Request failed').slice(0, 2000)}`))
            else if ('result' in frame) waiter.resolve(frame.result)
            else throw new Error('Invalid ACP response.')
          }
        } catch (error) { fail(error instanceof Error ? error : new Error('Invalid ACP output.')); return }
      }
      if (this.buffer.length > MAX_FRAME) fail(new Error('ACP frame exceeds 1 MiB.'))
    })
  }

  private write(frame: unknown): void {
    if (this.failure) throw this.failure
    if (!this.child.stdin.writable) throw new Error('ACP transport is closed.')
    const line = JSON.stringify(frame) + '\n'
    if (Buffer.byteLength(line) > MAX_FRAME) throw new Error('ACP request exceeds 1 MiB.')
    this.child.stdin.write(line)
  }

  request(method: string, params: unknown, timeoutMs = 25_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const timer = timeoutMs ? setTimeout(() => {
        // A timed-out mutation has an ambiguous result. Fence the connection instead of retrying.
        this.fail(new Error(`ACP ${method} timed out. Reconnect before sending again.`))
      }, timeoutMs) : undefined
      this.pending.set(id, { resolve, reject, timer })
      try { this.write({ jsonrpc: '2.0', id, method, params }) } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error)
      }
    })
  }

  notify(method: string, params: unknown): void { this.write({ jsonrpc: '2.0', method, params }) }
  reply(id: string | number, result: unknown): void { this.write({ jsonrpc: '2.0', id, result }) }
  unsupported(id: string | number): void { this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'This client does not expose files, terminals or authentication.' } }) }

  private kill(signal: NodeJS.Signals): void {
    if (!this.child.pid || (process.platform === 'win32' && this.ended)) return
    try {
      if (process.platform !== 'win32') process.kill(-this.child.pid, signal)
      else this.child.kill(signal)
    } catch { /* Already exited. */ }
  }

  close(reason = new Error('ACP connection closed.')): Promise<void> {
    if (this.closing) return this.closing
    this.failure ??= reason
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(this.failure) }
    this.pending.clear()
    this.closing = (async () => {
      this.child.stdin.end()
      const term = setTimeout(() => this.kill('SIGTERM'), 300)
      const kill = setTimeout(() => this.kill('SIGKILL'), 1200)
      try { await this.closed } finally { clearTimeout(term); clearTimeout(kill); process.removeListener('exit', this.exitHook) }
    })()
    return this.closing
  }
}
