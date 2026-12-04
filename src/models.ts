import { createHash, randomUUID } from 'node:crypto'
import { open, mkdir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { probeModels } from './acp-probe.js'

type JsonObject = Record<string, unknown>
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value)
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const unique = (values: string[]) => [...new Set(values)]

interface Provider {
  id: string; command: string; args: string[]; environment: NodeJS.ProcessEnv; fingerprint: string
}
interface ModelState {
  version: 1; settingsPath: string; providerId: string; fingerprint: string;
  knownModels: string[]; managedModels: string[]
}
export interface SyncOptions {
  settingsPath: string; providerId?: string; statePath?: string; cwd?: string;
  legacyModels?: string[]; timeoutMs?: number; dryRun?: boolean; signal?: AbortSignal
}
export interface SyncResult {
  providerId: string; current: string[]; aliases: string[]; changed: boolean; statePath: string; dryRun: boolean
}

function parseSettings(text: string): JsonObject {
  const value: unknown = JSON.parse(text)
  if (!object(value) || !object(value.providerInstances)) throw new Error('T3 settings has no providerInstances object')
  return value
}

function selectProvider(settings: JsonObject, requested?: string): Provider {
  const instances = settings.providerInstances as JsonObject
  const ids = requested ? [requested] : Object.keys(instances).filter(id => {
    const value = instances[id]
    return object(value) && value.driver === 'acpRegistry' && object(value.config)
      && typeof value.config.commandPath === 'string'
      && /^evot-(?:bridge|herdr)(?:\.cmd)?$/i.test(basename(value.config.commandPath))
  })
  if (ids.length !== 1) throw new Error('Select exactly one local evot provider with --provider <instance-id>')
  const id = ids[0]!
  const instance = instances[id]
  if (!object(instance) || instance.driver !== 'acpRegistry' || !object(instance.config)
    || instance.config.source !== 'local' || typeof instance.config.commandPath !== 'string'
    || !stringList(instance.config.commandArgs) || instance.config.commandArgs[0] !== 'acp') {
    throw new Error('Model sync requires a Local ACP command provider with acp as its first argument')
  }
  if (instance.config.customModels !== undefined && !stringList(instance.config.customModels)) throw new Error('T3 customModels must be an array of strings')
  const environment: NodeJS.ProcessEnv = {}
  if (instance.environment !== undefined) {
    if (!Array.isArray(instance.environment)) throw new Error('Invalid T3 provider environment')
    for (const variable of instance.environment) {
      if (!object(variable) || typeof variable.name !== 'string' || typeof variable.value !== 'string'
        || variable.secret !== undefined || variable.valueRedacted === true) {
        throw new Error('Model sync cannot resolve T3 secret references; use the normal evot config or --env-file')
      }
      environment[variable.name] = variable.value
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([
    instance.config.commandPath, instance.config.commandArgs, environment,
  ])).digest('hex')
  return { id, command: instance.config.commandPath, args: instance.config.commandArgs, environment, fingerprint }
}

async function loadState(path: string, settingsPath: string, providerId: string): Promise<ModelState | undefined> {
  let text: string
  try { text = await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const value: unknown = JSON.parse(text)
  if (!object(value) || value.version !== 1 || value.settingsPath !== settingsPath || value.providerId !== providerId
    || typeof value.fingerprint !== 'string' || !stringList(value.knownModels) || !stringList(value.managedModels)
    || value.knownModels.length > 5000 || value.managedModels.length > 5000) {
    throw new Error('Invalid model sync state; leave it intact and choose another --state-file')
  }
  return value as unknown as ModelState
}

class SettingsChanged extends Error {}
async function atomicWrite(path: string, text: string, expected?: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(text)
    await file.sync()
    await file.close()
    if (expected !== undefined && await readFile(path, 'utf8') !== expected) throw new SettingsChanged()
    await rename(temporary, path)
  } finally {
    await file.close().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}

async function backupOnce(path: string, text: string): Promise<void> {
  let file
  try { file = await open(`${path}.evot-bridge.bak`, 'wx', 0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    throw error
  }
  try { await file.writeFile(text); await file.sync() } finally { await file.close() }
}

async function acquireLock(path: string): Promise<() => Promise<void>> {
  try {
    const file = await open(path, 'wx', 0o600)
    try { await file.writeFile(String(process.pid)); await file.sync() } finally { await file.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // Do not reclaim by timeout/PID: racing reclaimers can delete a new
    // owner's lock. After a crash, require an operator to verify/remove it.
    throw new Error(`Model sync lock exists: ${path}; check for another sync before removing a stale lock`)
  }
  return async () => { await unlink(path) }
}

export async function syncModels(options: SyncOptions): Promise<SyncResult> {
  const settingsPath = await realpath(resolve(options.settingsPath))
  const initialSettings = parseSettings(await readFile(settingsPath, 'utf8'))
  const provider = selectProvider(initialSettings, options.providerId)
  const key = createHash('sha256').update(`${settingsPath}\0${provider.id}`).digest('hex').slice(0, 20)
  const stateRoot = process.platform === 'win32'
    ? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    : process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state')
  const statePath = resolve(options.statePath ?? join(stateRoot, 'evot-bridge', 'models', `${key}.json`))
  if (statePath === settingsPath) throw new Error('Model state must not overwrite T3 settings')
  if (!options.dryRun) await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
  const release = options.dryRun ? async () => {} : await acquireLock(`${statePath}.lock`)
  try {
    const state = await loadState(statePath, settingsPath, provider.id)
    const previousManaged = state?.managedModels ?? []
    const history = unique([
      ...(state?.fingerprint === provider.fingerprint ? state.knownModels : []),
      ...(options.legacyModels ?? []),
    ])
    if (history.length > 5000 || history.some(id => !id || id.length > 4096 || /[\p{Cc}]/u.test(id))) throw new Error('Invalid or oversized model history')
    const env = { ...process.env, ...provider.environment }
    delete env.EVOT_SESSION_HOOK
    for (const prefix of ['EVOT_BRIDGE_', 'EVOT_HERDR_']) {
      delete env[`${prefix}APP_SOCKET`]
      delete env[`${prefix}APP_TERMINAL_ID`]
    }
    const discovered = await probeModels({
      command: [provider.command, ...provider.args, '--ephemeral'], env,
      cwd: resolve(options.cwd ?? process.cwd()), history,
      timeoutMs: options.timeoutMs ?? 20_000, signal: options.signal,
    })
    if (options.signal?.aborted) throw new Error('Model sync cancelled')
    const knownModels = unique([...history, ...discovered.current])
    if (knownModels.length > 5000) throw new Error('Model history exceeds 5000 IDs; choose a new --state-file')
    let changed = false
    let managedModels: string[] = []
    for (let attempt = 0; ; attempt++) {
      const original = await readFile(settingsPath, 'utf8')
      const settings = parseSettings(original)
      const latest = selectProvider(settings, provider.id)
      if (latest.fingerprint !== provider.fingerprint || await realpath(resolve(options.settingsPath)) !== settingsPath) {
        throw new Error('T3 provider command/environment changed during discovery; retry the sync')
      }
      const instance = (settings.providerInstances as JsonObject)[provider.id] as JsonObject
      const config = instance.config as JsonObject
      const existing = (config.customModels ?? []) as string[]
      const userModels = existing.filter(id => !previousManaged.includes(id))
      const desired = unique([...discovered.current, ...discovered.aliases])
      managedModels = desired.filter(id => !userModels.includes(id))
      const nextModels = unique([...userModels, ...desired])
      changed = JSON.stringify(existing) !== JSON.stringify(nextModels)
      if (!changed || options.dryRun) break
      config.customModels = nextModels
      await backupOnce(settingsPath, original)
      try {
        await atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + '\n', original)
        break
      } catch (error) {
        if (!(error instanceof SettingsChanged) || attempt >= 4) throw error
      }
    }
    if (!options.dryRun) {
      const next: ModelState = {
        version: 1, settingsPath, providerId: provider.id, fingerprint: provider.fingerprint,
        knownModels, managedModels,
      }
      await atomicWrite(statePath, JSON.stringify(next, null, 2) + '\n')
    }
    return { providerId: provider.id, ...discovered, changed, statePath, dryRun: options.dryRun === true }
  } finally { await release() }
}

const HELP = `Usage: evot-bridge models sync [options]

Discover native evot ACP models and update a T3 Local ACP provider's customModels.
No prompts are sent. Normal evot-bridge acp stdio is unchanged.

  --watch                 Repeat until interrupted (default: every 300 seconds)
  --interval <seconds>    Poll interval, at least 5 seconds
  --provider <id>         T3 provider instance (auto-select one local evot provider)
  --settings <path>       T3 settings.json (default: ~/.t3/userdata/settings.json)
  --state-file <path>     Override the private model history file
  --legacy-model <id>     Seed a pre-sync model ID; repeat for multiple IDs
  --timeout <seconds>     Overall ACP discovery timeout (default: 20)
  --dry-run               Discover/report without writing settings or history
  --help                  Show this help
`

export async function runModels(args: string[]): Promise<number> {
  if (args.includes('--help') || args.length === 0) { process.stdout.write(HELP); return 0 }
  const controller = new AbortController()
  const stop = () => controller.abort()
  let watch = false
  let interval = 300
  const home = process.env.T3CODE_HOME ?? join(homedir(), '.t3')
  const options: SyncOptions = { settingsPath: join(home, 'userdata', 'settings.json'), legacyModels: [], signal: controller.signal }
  try {
    if (args[0] !== 'sync') throw new Error('Expected models sync; use --help for options')
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]!
      if (arg === '--watch') { watch = true; continue }
      if (arg === '--dry-run') { options.dryRun = true; continue }
      if (!['--interval', '--provider', '--settings', '--state-file', '--legacy-model', '--timeout'].includes(arg)) throw new Error(`Unknown models sync option: ${arg}`)
      const value = args[++index]
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`)
      if (arg === '--settings') options.settingsPath = value
      else if (arg === '--state-file') options.statePath = value
      else if (arg === '--provider') options.providerId = value
      else if (arg === '--legacy-model') options.legacyModels!.push(value)
      else {
        const number = Number(value)
        if (!Number.isFinite(number) || number < (arg === '--interval' ? 5 : 1) || number > 86_400) throw new Error(`Invalid seconds for ${arg}`)
        if (arg === '--interval') interval = number
        else options.timeoutMs = number * 1000
      }
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    do {
      try {
        const result = await syncModels(options)
        process.stderr.write(`evot-bridge models: ${result.providerId}: ${result.current.length} current, ${result.aliases.length} compatible historical IDs; ${result.dryRun ? 'dry run, ' : ''}${result.changed ? 'settings update' : 'unchanged'}\n`)
      } catch (error) {
        if (controller.signal.aborted) break
        process.stderr.write(`evot-bridge models: ${error instanceof SyntaxError ? 'Invalid JSON in settings or model state' : error instanceof Error ? error.message : 'Sync failed'}\n`)
        if (!watch) return 1
      }
      if (!watch) break
      try { await delay(interval * 1000, undefined, { signal: controller.signal }) } catch { break }
    } while (!controller.signal.aborted)
    return 0
  } catch (error) {
    process.stderr.write(`evot-bridge models: ${error instanceof Error ? error.message : 'Invalid arguments'}\n`)
    return 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
