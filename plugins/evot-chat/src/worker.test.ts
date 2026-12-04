import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as main from './worker'
import { agentSource } from './test-agent'
import type { ChatState } from './protocol'

async function fixture(run: (worker: TestWorker, cwd: string) => Promise<void>, options: MockHostOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'evot-chat-test-'))
  const cwd = await realpath(dir)
  const executable = join(cwd, 'fake-agent.cjs')
  await writeFile(executable, agentSource, { mode: 0o700 })
  const host = mockHost({ ...options, settings: { command: executable, ...options.settings }, results: {
    'workspace.list': { workspaces: [
      { id: 'local', kind: 'folder', name: 'Local', path: cwd, branch: null, hostId: 'local' },
      { id: 'legacy-local', kind: 'folder', name: 'Legacy local', path: cwd, branch: null, hostId: null },
      { id: 'remote', kind: 'folder', name: 'Remote', path: cwd, branch: null, hostId: 'ssh-host' },
    ], truncated: false }, ...options.results,
  } })
  const worker = await mountWorker(main, { host })
  try { await run(worker, cwd) } finally { await worker.deactivate(); await rm(cwd, { recursive: true, force: true }) }
}

async function waitFor(worker: TestWorker, predicate: (state: ChatState) => boolean): Promise<ChatState> {
  for (let i = 0; i < 300; i++) {
    const state = await worker.request('chat.state')
    if (predicate(state)) return state
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for chat state')
}

test('lists local workspaces only and refuses arbitrary workspace paths', async () => {
  await fixture(async (worker, cwd) => {
    assert.deepEqual(await worker.request('chat.workspaces'), [{ id: 'local', name: 'Local', path: cwd }, { id: 'legacy-local', name: 'Legacy local', path: cwd }])
    await assert.rejects(worker.request('chat.connect', { workspaceId: 'remote' }), /local Orca workspace/)
    await assert.rejects(worker.request('chat.connect', { workspaceId: '/tmp/arbitrary' }), /local Orca workspace/)
    await assert.rejects(worker.request('chat.send', { text: 'hello' }), /Connect first/)
    assert.deepEqual(worker.refusals, [])
  })
})

test('streams, selects models, saves and resumes without replaying prompts or private reasoning', async () => {
  await fixture(async worker => {
    const connected = await worker.request('chat.connect', { workspaceId: 'local' })
    assert.equal(connected.phase, 'ready')
    assert.equal(connected.models.length, 2)
    assert.equal((await worker.request('chat.model', { value: 'fake:two' })).model, 'fake:two')
    await assert.rejects(worker.request('chat.model', { value: 'not-advertised' }), /advertised model/)
    await worker.request('chat.send', { text: '你好' })
    const done = await waitFor(worker, state => state.phase === 'ready')
    assert.deepEqual(done.entries.map(e => [e.role, e.text]), [['user', '你好'], ['assistant', 'Hello world.']])
    await worker.request('chat.disconnect')
    const saved = worker.host.data().storage['chat:local'] as { sessionId: string; entries: unknown[] }
    assert.equal(saved.sessionId, 'fixture-session')
    assert.equal(saved.entries.length, 2)
    const resumed = await worker.request('chat.connect', { workspaceId: 'local' })
    assert.equal(resumed.phase, 'ready')
    assert.equal(resumed.sessionId, done.sessionId)
    assert.equal(resumed.entries.filter(e => e.role === 'user').length, 1)
    assert.ok(resumed.entries.some(e => e.role === 'notice' && e.text.includes('Resumed')))
    const fresh = await worker.request('chat.connect', { workspaceId: 'local', fresh: true })
    assert.deepEqual(fresh.entries, [])
    assert.deepEqual(worker.refusals, [])
  })
})

test('requires a valid explicit permission choice and rejects concurrent turns', async () => {
  await fixture(async worker => {
    await worker.request('chat.connect', { workspaceId: 'local' })
    await worker.request('chat.send', { text: 'permission' })
    const asking = await waitFor(worker, state => state.permissions.length === 1)
    assert.equal(asking.phase, 'running')
    await assert.rejects(worker.request('chat.send', { text: 'duplicate' }), /Connect first/)
    await assert.rejects(worker.request('chat.disconnect'), /Stop the current turn/)
    await assert.rejects(worker.request('chat.permission', { id: asking.permissions[0].id, option: 'forged' }), /invalid/)
    await worker.request('chat.permission', { id: asking.permissions[0].id, option: 'yes' })
    const done = await waitFor(worker, state => state.phase === 'ready')
    assert.deepEqual(done.permissions, [])
    assert.ok(done.entries.some(e => e.role === 'tool' && e.status === 'completed' && e.text.includes('selected')))
    await assert.rejects(worker.request('chat.permission', { id: asking.permissions[0].id, option: 'yes' }), /no longer pending/)
  })
})

test('stops generation, bounds output and recovers from a subprocess crash', async () => {
  await fixture(async worker => {
    await worker.request('chat.connect', { workspaceId: 'local' })
    await worker.request('chat.send', { text: 'wait' })
    await worker.request('chat.cancel')
    const stopped = await waitFor(worker, state => state.phase === 'ready')
    assert.ok(stopped.entries.some(e => e.text === 'Generation stopped.'))
    await worker.request('chat.send', { text: 'large' })
    const large = await waitFor(worker, state => state.phase === 'ready')
    assert.equal(large.trimmed, true)
    assert.ok(large.entries.reduce((sum, e) => sum + e.text.length, 0) <= 26_000)
    await worker.request('chat.send', { text: 'crash' })
    const failed = await waitFor(worker, state => state.phase === 'disconnected')
    assert.match(failed.error, /disconnected/)
    const resumed = await worker.request('chat.connect', { workspaceId: 'local' })
    assert.equal(resumed.phase, 'ready')
    assert.equal(resumed.entries.filter(e => e.role === 'user' && e.text === 'crash').length, 1)
  })
})

test('does not silently replace a missing session after resume fails', async () => {
  await fixture(async (worker, cwd) => {
    worker.host.respond('storage.get', { value: { version: 1, path: cwd, sessionId: 'missing', entries: [] } })
    const failed = await worker.request('chat.connect', { workspaceId: 'local' })
    assert.equal(failed.phase, 'disconnected')
    assert.match(failed.error, /Session not found/)
    const fresh = await worker.request('chat.connect', { workspaceId: 'local', fresh: true })
    assert.equal(fresh.phase, 'ready')
  })
})

test('Stop during transcript persistence prevents a late prompt submission', async () => {
  await fixture(async (_worker, cwd) => {
    let blocked = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    // Direct API seam: the mock host serializes RPCs, so a blocked host request cannot
    // model a second panel's concurrent Stop request through mountWorker.
    const controller = new main.ChatController({
      host: { call: async () => ({ workspaces: [{ id: 'local', name: 'Local', path: cwd, hostId: 'local' }] }) },
      settings: { get: async () => ({ command: join(cwd, 'fake-agent.cjs') }) },
      storage: { get: async () => null, set: async () => { if (blocked) await gate } },
      panels: { post: () => {} },
    } as unknown as OrcaWorkerApi)
    try {
      await controller.connect('local')
      blocked = true
      const sending = controller.send('must not run')
      controller.cancel()
      release()
      const done = await sending
      assert.equal(done.phase, 'ready')
      assert.ok(done.entries.some(e => e.text === 'Generation stopped before submission.'))
      assert.equal(done.entries.some(e => e.role === 'assistant'), false)
    } finally { release(); await controller.dispose() }
  })
})

test('reports executable setup failures without leaving a connected worker', async () => {
  await fixture(async worker => {
    const state = await worker.request('chat.connect', { workspaceId: 'local' })
    assert.equal(state.phase, 'disconnected')
    assert.match(state.error, /Cannot start/)
  }, { settings: { command: '/does-not-exist/evot' } })
})
