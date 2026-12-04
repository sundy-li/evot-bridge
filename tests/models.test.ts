import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { syncModels } from '../src/models.js'
import { modelOption } from '../src/acp-probe.js'
import { spawnCommand } from '../src/process.js'

const wrapper = fileURLToPath(new URL('../bin/evot-bridge', import.meta.url))
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'evot-bridge-models-'))
  const command = join(directory, 'evot-bridge')
  const catalog = join(directory, 'catalog.json')
  const capture = join(directory, 'requests.ndjson')
  const settingsPath = join(directory, 'settings.json')
  const statePath = join(directory, 'state.json')
  await writeFile(catalog, JSON.stringify({ values: ['old:alpha', 'old:beta'] }))
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const catalog = JSON.parse(fs.readFileSync(process.env.CATALOG, 'utf8'));
let current = catalog.values[0];
const config = () => ({configOptions: [{id:'model',type:'select',category:'model',currentValue:current,
  options:catalog.values.map(value => ({value,name:value}))}]});
const reply = (id,result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
 const frame = JSON.parse(line);
 fs.appendFileSync(process.env.CAPTURE, JSON.stringify({method:frame.method,params:frame.params,args:process.argv.slice(2),
   hook:process.env.EVOT_SESSION_HOOK, socket:process.env.EVOT_HERDR_APP_SOCKET})+'\\n');
 if (catalog.malformed) {process.stdout.write('not rpc\\n');return;}
 if (catalog.hang) return;
 if (frame.method === 'initialize') return reply(frame.id,{protocolVersion:1});
 if (frame.method === 'session/new') {
   if (catalog.editSettings) {
     const path = process.env.SETTINGS;
     const settings = JSON.parse(fs.readFileSync(path,'utf8'));
     settings.other = 'concurrent edit';
     if (catalog.editCommand) settings.providerInstances.evot.config.commandPath = '/changed/command';
     fs.writeFileSync(path,JSON.stringify(settings));
   }
   return reply(frame.id,{sessionId:'isolated',...config()});
 }
 if (frame.method === 'session/set_config_option') {
   const mapped = (catalog.aliases || {})[frame.params.value];
   if (!mapped && !catalog.values.includes(frame.params.value)) {
     return process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,error:{code:catalog.errorCode || -32602,message:'rejected'}})+'\\n');
   }
   current = mapped || frame.params.value;
   return reply(frame.id,config());
 }
 if (frame.method === 'session/close') return reply(frame.id,{});
 process.exit(90); // Discovery must never send a prompt or execute tools.
});
`)
  await chmod(command, 0o755)
  const settings = {
    other: 'keep',
    providerInstances: {
      evot: {
        driver: 'acpRegistry', enabled: true,
        environment: [
          { name: 'CATALOG', value: catalog, sensitive: false },
          { name: 'CAPTURE', value: capture, sensitive: false },
          { name: 'SETTINGS', value: settingsPath, sensitive: false },
          { name: 'EVOT_SESSION_HOOK', value: '/must/not/run', sensitive: false },
          { name: 'EVOT_HERDR_APP_SOCKET', value: '/must/not/use', sensitive: false },
        ],
        config: { source: 'local', commandPath: command, commandArgs: ['acp'], customModels: ['user:special'] },
      },
      other: { driver: 'other', config: { token: 'preserve-secret' } },
    },
  }
  await writeFile(settingsPath, JSON.stringify(settings, null, 2))
  return {
    directory, catalog, capture, settingsPath, statePath, settings,
    options: { settingsPath, statePath, cwd: directory, timeoutMs: 2000 },
    async update(value: unknown) { await writeFile(catalog, JSON.stringify(value)) },
    async custom() { return JSON.parse(await readFile(settingsPath, 'utf8')).providerInstances.evot.config.customModels },
    async cleanup() { await rm(directory, { recursive: true, force: true }) },
  }
}

test('discovers dynamically, preserves user settings, backs up once, and is idempotent', async () => {
  const f = await fixture()
  try {
    const original = await readFile(f.settingsPath, 'utf8')
    const first = await syncModels(f.options)
    expect(first.current).toEqual(['old:alpha', 'old:beta'])
    expect(first.changed).toBe(true)
    expect(await f.custom()).toEqual(['user:special', 'old:alpha', 'old:beta'])
    const saved = JSON.parse(await readFile(f.settingsPath, 'utf8'))
    expect(saved.other).toBe('keep')
    expect(saved.providerInstances.other.config.token).toBe('preserve-secret')
    expect(await readFile(`${f.settingsPath}.evot-bridge.bak`, 'utf8')).toBe(original)
    expect((await stat(f.statePath)).mode & 0o777).toBe(0o600)
    expect((await syncModels(f.options)).changed).toBe(false)
    const requests = (await readFile(f.capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(requests.every(r => !r.hook && !r.socket)).toBe(true)
    expect(requests[0].args).toEqual(['acp', '--ephemeral'])
    expect(requests.some(r => r.method === 'session/prompt')).toBe(false)
    expect(requests.filter(r => r.method === 'session/close')).toHaveLength(2)
  } finally { await f.cleanup() }
})

test('keeps native-validated history across regrouping and prunes only managed removed models', async () => {
  const f = await fixture()
  try {
    await syncModels(f.options)
    await f.update({ values: ['new:alpha', 'new:gamma'], aliases: { 'old:alpha': 'new:alpha' } })
    const result = await syncModels(f.options)
    expect(result.aliases).toEqual(['old:alpha'])
    expect(await f.custom()).toEqual(['user:special', 'new:alpha', 'new:gamma', 'old:alpha'])
    await f.update({ values: ['next:gamma'], aliases: { 'new:gamma': 'next:gamma' } })
    await syncModels(f.options)
    expect(await f.custom()).toEqual(['user:special', 'next:gamma', 'new:gamma'])
  } finally { await f.cleanup() }
})

test('can seed an already expired ID once without selecting a different model', async () => {
  const f = await fixture()
  try {
    await f.update({ values: ['new:alpha', 'new:beta'], aliases: {
      'legacy:alpha': 'new:alpha', 'wrong:alpha': 'new:beta',
    } })
    const result = await syncModels({ ...f.options, legacyModels: ['legacy:alpha', 'wrong:alpha', 'missing:alpha', 'gone:model'] })
    expect(result.aliases).toEqual(['legacy:alpha'])
    expect(await f.custom()).toEqual(['user:special', 'new:alpha', 'new:beta', 'legacy:alpha'])
    expect((await syncModels(f.options)).aliases).toEqual(['legacy:alpha'])
  } finally { await f.cleanup() }
})

for (const scenario of ['empty', 'malformed', 'timeout', 'transport-error'] as const) {
  test(`keeps last-known-good settings/history on ${scenario} discovery`, async () => {
    const f = await fixture()
    try {
      await syncModels(f.options)
      const before = await readFile(f.settingsPath, 'utf8')
      const history = await readFile(f.statePath, 'utf8')
      await f.update(scenario === 'empty' ? { values: [] }
        : scenario === 'malformed' ? { values: ['new:alpha'], malformed: true }
        : scenario === 'timeout' ? { values: ['new:alpha'], hang: true }
        : { values: ['new:alpha'], errorCode: -32603 })
      await expect(syncModels({ ...f.options, timeoutMs: 300 })).rejects.toThrow()
      expect(await readFile(f.settingsPath, 'utf8')).toBe(before)
      expect(await readFile(f.statePath, 'utf8')).toBe(history)
      await expect(stat(`${f.statePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.cleanup() }
  })
}

test('a missing ACP command fails without changing T3 settings or leaking a lock', async () => {
  const f = await fixture()
  try {
    await rm(f.settings.providerInstances.evot.config.commandPath)
    const before = await readFile(f.settingsPath, 'utf8')
    await expect(syncModels(f.options)).rejects.toThrow('Could not start')
    expect(await readFile(f.settingsPath, 'utf8')).toBe(before)
    await expect(stat(`${f.statePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await f.cleanup() }
})

test('dry-run leaves settings, backups, and history untouched', async () => {
  const f = await fixture()
  try {
    const before = await readFile(f.settingsPath, 'utf8')
    const result = await syncModels({ ...f.options, dryRun: true })
    expect(result.changed).toBe(true)
    expect(await readFile(f.settingsPath, 'utf8')).toBe(before)
    await expect(stat(f.statePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(`${f.settingsPath}.evot-bridge.bak`)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await f.cleanup() }
})

test('merges unrelated concurrent edits but rejects a changed probe command', async () => {
  const f = await fixture()
  try {
    await f.update({ values: ['new:alpha'], editSettings: true })
    await syncModels(f.options)
    expect(JSON.parse(await readFile(f.settingsPath, 'utf8')).other).toBe('concurrent edit')
    const before = await readFile(f.statePath, 'utf8')
    await f.update({ values: ['changed:alpha'], editSettings: true, editCommand: true })
    await expect(syncModels(f.options)).rejects.toThrow('command/environment changed')
    expect(await readFile(f.statePath, 'utf8')).toBe(before)
  } finally { await f.cleanup() }
})

test('refuses lock contention, unknown state versions, and unresolved secret references', async () => {
  const f = await fixture()
  try {
    await writeFile(`${f.statePath}.lock`, String(process.pid))
    await expect(syncModels(f.options)).rejects.toThrow('lock exists')
    await rm(`${f.statePath}.lock`)
    await writeFile(f.statePath, JSON.stringify({ version: 99 }))
    await expect(syncModels(f.options)).rejects.toThrow('Invalid model sync state')
    await rm(f.statePath)
    const settings: any = f.settings
    settings.providerInstances.evot.environment[0].secret = { type: 'vault', id: 'secret' }
    await writeFile(f.settingsPath, JSON.stringify(settings))
    await expect(syncModels(f.options)).rejects.toThrow('secret references')
  } finally { await f.cleanup() }
})

test.skipIf(process.platform === 'win32')('preserves a symlinked T3 settings file', async () => {
  const f = await fixture()
  try {
    const link = join(f.directory, 'linked-settings.json')
    await symlink(f.settingsPath, link)
    await syncModels({ ...f.options, settingsPath: link })
    expect(await realpath(link)).toBe(await realpath(f.settingsPath))
    expect(await f.custom()).toContain('old:alpha')
  } finally { await f.cleanup() }
})

test('parses grouped model choices and rejects malformed/empty choices', () => {
  expect(modelOption({ configOptions: [{ category: 'model', type: 'select', id: 'model', currentValue: 'p:m',
    options: [{ name: 'group', options: [{ value: 'p:m' }] }] }] }).values).toEqual(['p:m'])
  expect(() => modelOption({ configOptions: [] })).toThrow('model selector')
})

test('models command has standalone help and rejects invalid watch intervals', () => {
  const help = spawnSync(process.execPath, [wrapper, 'models', '--help'], { encoding: 'utf8', timeout: 5000 })
  expect(help.status, help.stderr).toBe(0)
  expect(help.stdout).toContain('models sync')
  const invalid = spawnSync(process.execPath, [wrapper, 'models', 'sync', '--interval', '0'], { encoding: 'utf8', timeout: 5000 })
  expect(invalid.status).toBe(1)
  expect(invalid.stdout).toBe('')
})

test('watch stops cleanly without swallowing ACP output or changing the configured command', async () => {
  const f = await fixture()
  const { child, exited } = spawnCommand([process.execPath, wrapper, 'models', 'sync', '--watch', '--settings', f.settingsPath,
    '--state-file', f.statePath, '--interval', '5'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const output: Buffer[] = []
  child.stdout!.on('data', chunk => output.push(chunk))
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.stderr!.once('data', chunk => String(chunk).includes('2 current') ? resolve() : reject(new Error(String(chunk))))
      child.once('close', () => reject(new Error('Watcher exited before sync completed')))
    })
    await f.update({ values: ['new:alpha'], aliases: { 'old:alpha': 'new:alpha' } })
    await new Promise<void>((resolve, reject) => {
      child.stderr!.once('data', chunk => String(chunk).includes('1 current, 1 compatible') ? resolve() : reject(new Error(String(chunk))))
    })
    child.kill('SIGTERM')
    expect(await exited).toBe(0)
    expect(Buffer.concat(output).length).toBe(0)
    expect(await f.custom()).toEqual(['user:special', 'new:alpha', 'old:alpha'])
  } finally { child.kill('SIGKILL'); await exited.catch(() => {}); await f.cleanup() }
}, 15_000)
