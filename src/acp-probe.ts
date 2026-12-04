import { spawnCommand, terminateProcessTree } from './process.js'
import { setTimeout as delay } from 'node:timers/promises'

const MAX_FRAME = 1_048_576
export class ProbeRpcError extends Error {
  constructor(readonly code: number) { super(`ACP catalog request failed (${code})`) }
}

type ObjectValue = Record<string, unknown>
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function modelOption(result: unknown): { id: string; current: string; values: string[] } {
  if (!object(result) || !Array.isArray(result.configOptions)) throw new Error('ACP did not return model config options')
  const option = result.configOptions.find(value => object(value) && value.category === 'model')
  if (!object(option) || option.type !== 'select' || typeof option.id !== 'string'
    || typeof option.currentValue !== 'string' || !Array.isArray(option.options)) {
    throw new Error('ACP did not advertise a model selector')
  }
  const values: string[] = []
  const visit = (options: unknown[], depth = 0) => {
    if (depth > 8) throw new Error('ACP model groups are too deeply nested')
    for (const value of options) {
      if (!object(value)) throw new Error('Invalid ACP model option')
      if (Array.isArray(value.options)) visit(value.options, depth + 1)
      else if (typeof value.value === 'string' && value.value.length > 0
        && value.value.length <= 4096 && !/[\p{Cc}]/u.test(value.value)) values.push(value.value)
      else throw new Error('Invalid ACP model ID')
      if (values.length > 2000) throw new Error('ACP model catalog exceeds 2000 entries')
    }
  }
  visit(option.options)
  if (values.length === 0) throw new Error('ACP returned an empty model catalog; keeping the previous catalog')
  return { id: option.id, current: option.currentValue, values: [...new Set(values)] }
}

export async function probeModels(options: {
  command: string[]; env: NodeJS.ProcessEnv; cwd: string; history: string[];
  timeoutMs: number; signal?: AbortSignal;
}): Promise<{ current: string[]; aliases: string[] }> {
  if (options.signal?.aborted) throw new Error('Model sync cancelled')
  const { child, exited } = spawnCommand(options.command, {
    env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
  })
  let nextId = 0
  let failure: Error | undefined
  let buffered = Buffer.alloc(0)
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  const fail = (error: Error) => {
    failure ??= error
    for (const waiter of pending.values()) waiter.reject(failure)
    pending.clear()
  }
  const write = (frame: unknown) => {
    if (!child.stdin?.writable) throw new Error('ACP catalog transport is closed')
    child.stdin.write(JSON.stringify(frame) + '\n')
  }
  const request = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return }
    const id = ++nextId
    pending.set(id, { resolve, reject })
    try { write({ jsonrpc: '2.0', id, method, params }) } catch {
      fail(new Error('Could not write ACP catalog request'))
    }
  })
  child.once('error', () => fail(new Error('Could not start the configured ACP command')))
  child.stdin!.on('error', () => fail(new Error('ACP catalog input closed unexpectedly')))
  child.once('close', () => fail(new Error('ACP catalog process exited before replying')))
  child.stdout!.on('data', (chunk: Buffer) => {
    if (failure) return
    buffered = Buffer.concat([buffered, chunk])
    let newline: number
    while ((newline = buffered.indexOf(10)) !== -1) {
      if (newline > MAX_FRAME) { fail(new Error('ACP catalog frame exceeds 1 MiB')); return }
      const line = buffered.subarray(0, newline).toString('utf8')
      buffered = buffered.subarray(newline + 1)
      if (!line.trim()) continue
      try {
        const frame: unknown = JSON.parse(line)
        if (!object(frame) || frame.jsonrpc !== '2.0') throw new Error('Invalid ACP frame')
        if (typeof frame.method === 'string') {
          if (typeof frame.id === 'number' || typeof frame.id === 'string') {
            // Discovery never approves tools, reads files, or handles login.
            write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Catalog discovery does not support client requests' } })
          }
          continue
        }
        if (typeof frame.id !== 'number') continue
        const waiter = pending.get(frame.id)
        if (!waiter) continue
        pending.delete(frame.id)
        if (object(frame.error)) waiter.reject(new ProbeRpcError(typeof frame.error.code === 'number' ? frame.error.code : -32603))
        else if ('result' in frame) waiter.resolve(frame.result)
        else waiter.reject(new Error('Invalid ACP catalog response'))
      } catch { fail(new Error('ACP catalog output is not valid JSON-RPC')); return }
    }
    if (buffered.length > MAX_FRAME) fail(new Error('ACP catalog frame exceeds 1 MiB'))
  })
  const timer = setTimeout(() => fail(new Error('ACP model discovery timed out; keeping the previous catalog')), options.timeoutMs)
  const abort = () => fail(new Error('Model sync cancelled'))
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  try {
    const initialized = await request('initialize', {
      protocolVersion: 2, clientInfo: { name: 'evot-bridge-model-sync', version: '1' }, clientCapabilities: {},
    })
    if (!object(initialized) || ![1, 2].includes(Number(initialized.protocolVersion))) throw new Error('Unsupported ACP protocol version')
    const created = await request('session/new', { cwd: options.cwd, mcpServers: [] })
    if (!object(created) || typeof created.sessionId !== 'string') throw new Error('ACP did not create a catalog session')
    const sessionId = created.sessionId
    const catalog = modelOption(created)
    const current = new Set(catalog.values)
    const modelNames = new Set(catalog.values.map(modelName))
    const aliases: string[] = []
    for (const alias of [...new Set(options.history)]) {
      if (current.has(alias) || !modelNames.has(modelName(alias))) continue
      try {
        const selected = modelOption(await request('session/set_config_option', {
          sessionId, configId: catalog.id, value: alias,
        }))
        // Let native evot resolve regrouping. Never guess a provider or accept
        // an unknown/removed model merely because the agent accepts BYOK IDs.
        if (current.has(selected.current) && modelName(selected.current) === modelName(alias)) aliases.push(alias)
      } catch (error) {
        if (!(error instanceof ProbeRpcError) || error.code !== -32602) throw error
      }
    }
    await request('session/close', { sessionId })
    return { current: catalog.values, aliases }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    // Close the isolated --ephemeral session via EOF on failures, too. Do not
    // wait for another RPC after the overall timeout/cancellation has fired.
    child.stdin?.end()
    try {
      const ended = await Promise.race([exited.then(() => true), delay(500).then(() => false)])
      if (!ended) {
        terminateProcessTree(child.pid, 'SIGTERM')
        await Promise.race([exited, delay(200)])
        terminateProcessTree(child.pid, 'SIGKILL')
        await exited
      }
    } catch { /* Spawn failure is reported by the pending request. */ }
  }
}

function modelName(value: string): string {
  const colon = value.indexOf(':')
  return colon < 1 ? value : value.slice(colon + 1)
}
