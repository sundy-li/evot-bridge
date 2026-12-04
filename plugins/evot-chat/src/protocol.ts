export type Workspace = { id: string; name: string; path: string }
export type Entry = { id: string; role: 'user' | 'assistant' | 'tool' | 'notice'; text: string; title?: string; status?: string }
export type Permission = { id: string; title: string; input: string; options: { id: string; name: string; kind: string }[] }
export type ChatState = {
  revision: number
  phase: 'disconnected' | 'connecting' | 'ready' | 'running' | 'stopping'
  workspace: Workspace | null
  sessionId: string
  entries: Entry[]
  permissions: Permission[]
  models: { value: string; label: string }[]
  model: string
  error: string
  trimmed: boolean
}
export const initialState = (): ChatState => ({ revision: 0, phase: 'disconnected', workspace: null, sessionId: '', entries: [], permissions: [], models: [], model: '', error: '', trimmed: false })

declare module 'orca' {
  interface PluginRequests {
    'chat.state': { output: ChatState }
    'chat.workspaces': { output: Workspace[] }
    'chat.connect': { input: { workspaceId: string; fresh?: boolean }; output: ChatState }
    'chat.disconnect': { output: ChatState }
    'chat.send': { input: { text: string }; output: ChatState }
    'chat.cancel': { output: ChatState }
    'chat.model': { input: { value: string }; output: ChatState }
    'chat.permission': { input: { id: string; option: string }; output: ChatState }
  }
  interface PluginPanelEvents { 'chat.changed': ChatState }
}
