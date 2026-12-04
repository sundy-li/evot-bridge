import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { AcpClient } from './acp'
import { agentSource } from './test-agent'

async function fixture(run: (client: AcpClient, failures: Error[]) => Promise<void>, source = agentSource) {
  const cwd = await mkdtemp(join(tmpdir(), 'evot-chat-transport-'))
  const command = join(cwd, 'agent.cjs')
  await writeFile(command, source, { mode: 0o700 })
  const failures: Error[] = []
  const client = new AcpClient(command, [], { cwd, env: process.env,
    onNotification: () => {}, onRequest: () => {}, onFailure: error => failures.push(error),
  })
  try { await run(client, failures) } finally { await client.close(); await rm(cwd, { recursive: true, force: true }) }
}

test('timeouts fence the transport, report failure once and never retry mutations', async () => {
  await fixture(async (client, failures) => {
    await client.request('initialize', {})
    await assert.rejects(client.request('session/prompt', { prompt: [{ text: 'wait' }] }, 30), /timed out/)
    await assert.rejects(client.request('session/new', {}), /timed out/)
    assert.equal(failures.length, 1)
  })
})

test('rejects malformed stdout and oversized frames without hanging pending RPCs', async () => {
  await fixture(async (client, failures) => {
    await client.request('initialize', {})
    await assert.rejects(client.request('session/prompt', { prompt: [{ text: 'malformed' }] }), /JSON|Unexpected token/)
    assert.equal(failures.length, 1)
  })
  await fixture(async (client, failures) => {
    await assert.rejects(client.request('initialize', {}), /exceeds 1 MiB/)
    assert.equal(failures.length, 1)
  }, '#!/usr/bin/env node\nprocess.stdin.on("data", () => process.stdout.write("x".repeat(1024 * 1024 + 1) + "\\n"));\n')
})

test('graceful close is idempotent and does not report an unexpected failure', async () => {
  await fixture(async (client, failures) => {
    await client.request('initialize', {})
    await Promise.all([client.close(), client.close()])
    assert.deepEqual(failures, [])
  })
})

test('POSIX cleanup reaches descendants even after the wrapper exits', async () => {
  if (process.platform === 'win32') return
  await fixture(async (client, failures) => {
    const start = Date.now()
    await assert.rejects(client.request('initialize', {}), /disconnected/)
    await client.close()
    assert.ok(Date.now() - start < 3000)
    assert.equal(failures.length, 1)
  }, '#!/usr/bin/env node\nrequire("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });\nsetTimeout(() => process.exit(0), 30);\n')
})
