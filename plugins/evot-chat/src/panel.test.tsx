import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { initialState, type ChatState } from './protocol'

const workspace = { id: 'local', name: 'Project', path: '/projects/demo' }
const ready = (): ChatState => ({ ...initialState(), revision: 2, phase: 'ready', workspace, sessionId: 'session' })

test('requires workspace selection, connects and sends Chinese text only through Send', async () => {
  let current = initialState()
  const sent: string[] = []
  const host = mockHost({ requests: {
    'chat.state': () => current,
    'chat.workspaces': [workspace],
    'chat.connect': ({ workspaceId }) => {
      assert.equal(workspaceId, 'local')
      return current = ready()
    },
    'chat.send': ({ text }) => {
      sent.push(text)
      return current = { ...current, revision: 3, phase: 'running', entries: [{ id: 'user', role: 'user', text }] }
    },
    'chat.cancel': () => current = { ...current, revision: 4, phase: 'ready' },
  } })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.find({ text: 'Connect / Resume', type: 'Button' })?.disabled, true)
    await view.select({ label: 'Local workspace' }, 'local')
    await view.press({ text: 'Connect / Resume' })
    assert.equal(view.find({ text: 'Send', type: 'Button' })?.disabled, true)
    await view.type({ label: 'Message evot' }, '请帮我检查代码', { submit: true })
    assert.deepEqual(sent, []) // Enter confirms IME/newlines, never submits a partial draft.
    await view.press({ text: 'Send' })
    assert.deepEqual(sent, ['请帮我检查代码'])
    assert.equal(view.valueOf({ label: 'Message evot' }), '')
    assert.ok(view.find({ text: 'Stop', type: 'Button' }))
    await view.press({ text: 'Stop' })
    assert.ok(view.find({ text: 'Send', type: 'Button' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally { await view.unmount() }
})

test('shows approvals and ignores stale worker snapshots', async () => {
  const current = { ...ready(), revision: 10, phase: 'running' as const, permissions: [{ id: 'permission', title: 'Read README', input: '{}', options: [{ id: 'yes', name: 'Allow once', kind: 'allow_once' }, { id: 'no', name: 'Reject once', kind: 'reject_once' }] }] }
  const choices: string[] = []
  const view = await mount(panel, { host: mockHost({ requests: {
    'chat.state': current,
    'chat.workspaces': [workspace],
    'chat.permission': ({ id, option }) => {
      assert.equal(id, 'permission'); choices.push(option)
      return { ...current, revision: 11, permissions: [] }
    },
  } }) })
  try {
    assert.ok(view.find({ text: 'Tool approval required', type: 'Callout' }) || view.find({ text: /Tool approval required/ }))
    await view.post('chat.changed', { ...initialState(), revision: 1 })
    assert.ok(view.find({ text: 'Allow once', type: 'Button' }))
    await view.press({ text: 'Allow once' })
    assert.deepEqual(choices, ['yes'])
    assert.equal(view.find({ text: 'Allow once', type: 'Button' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('keeps the draft if admission fails and displays a useful error', async () => {
  const view = await mount(panel, { host: mockHost({ requests: {
    'chat.state': ready(), 'chat.workspaces': [workspace],
    'chat.send': () => { throw new Error('Connection lost') },
  } }) })
  try {
    await view.type({ label: 'Message evot' }, 'keep this draft')
    await view.press({ text: 'Send' })
    assert.equal(view.valueOf({ label: 'Message evot' }), 'keep this draft')
    assert.ok(view.find({ text: /Connection lost/ }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})
