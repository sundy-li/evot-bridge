// Deterministic ACP subprocess for tests only. No provider calls or workspace changes.
export const agentSource = String.raw`#!/usr/bin/env node
const readline = require('node:readline');
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const result = (id, value) => send({ id, result: value });
const configs = value => ({ configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: value, options: [{ name: 'Test models', options: [{ value: 'fake:one', name: 'One' }, { value: 'fake:two', name: 'Two' }] }] }] });
let promptId;
let session = 'fixture-session';
const update = update => send({ method: 'session/update', params: { sessionId: session, update } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const f = JSON.parse(line);
  if (!f.method) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(f.result) } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Approved response.' } });
    result(promptId, { stopReason: 'end_turn' });
    return;
  }
  switch (f.method) {
    case 'initialize': result(f.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }); break;
    case 'session/new': result(f.id, { sessionId: session, ...configs('fake:one') }); break;
    case 'session/resume':
      if (f.params.sessionId === 'missing') send({ id: f.id, error: { code: -32002, message: 'Session not found' } });
      else { session = f.params.sessionId; result(f.id, configs('fake:one')); }
      break;
    case 'session/set_config_option': result(f.id, configs(f.params.value)); break;
    case 'session/cancel': if (promptId) result(promptId, { stopReason: 'cancelled' }); break;
    case 'session/prompt': {
      promptId = f.id;
      const text = f.params.prompt[0].text;
      if (text === 'wait') break;
      if (text === 'crash') { process.exit(2); break; }
      if (text === 'malformed') { process.stdout.write('not json\n'); break; }
      if (text === 'permission') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read file', rawInput: { path: 'README.md' }, status: 'pending' });
        send({ id: 'approval-1', method: 'session/request_permission', params: { sessionId: session, toolCall: { title: 'Read file', rawInput: { path: 'README.md' } }, options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject once', kind: 'reject_once' }] } });
        break;
      }
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE REASONING' } });
      for (const part of text === 'large' ? Array(60).fill('x'.repeat(6000)) : ['Hello ', 'world.']) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
      result(f.id, { stopReason: 'end_turn' });
      break;
    }
    default: send({ id: f.id, error: { code: -32601, message: 'Unknown method' } });
  }
});
`
