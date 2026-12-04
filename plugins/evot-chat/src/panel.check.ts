import { defineCheck } from 'orca/testing'
import { initialState, type ChatState } from './protocol'

const workspace = { id: 'demo', name: 'evot-bridge', path: '/projects/evot-bridge' }
const connected: ChatState = {
  ...initialState(), revision: 1, phase: 'ready', workspace, sessionId: 'preview-only',
  models: [{ value: 'demo', label: 'Configured evot model' }], model: 'demo',
  entries: [
    { id: 'u', role: 'user', text: '帮我看看这个项目如何接入 Orca。' },
    { id: 't', role: 'tool', title: 'Read README.md', status: 'completed', text: 'Project documentation loaded.' },
    { id: 'a', role: 'assistant', text: '可以通过独立的 **evot Chat** 插件面板接入。\n\n- 使用 ACP 流式通信\n- 在当前工作区执行任务\n- 工具调用先请求你的确认' },
  ],
}

export default defineCheck({
  fresh: { requests: { 'chat.state': initialState(), 'chat.workspaces': [workspace] } },
  conversation: { requests: { 'chat.state': connected, 'chat.workspaces': [workspace] } },
  approval: { requests: { 'chat.state': {
    ...connected, phase: 'running', permissions: [{ id: 'preview', title: 'Run project tests', input: '{"command":"npm test"}', options: [
      { id: 'allow', name: 'Allow once', kind: 'allow_once' },
      { id: 'reject', name: 'Reject once', kind: 'reject_once' },
    ] }],
  }, 'chat.workspaces': [workspace] } },
  error: { requests: { 'chat.state': { ...initialState(), error: 'Cannot start evot-bridge. Configure an absolute executable path in plugin Settings.' }, 'chat.workspaces': [] } },
})
