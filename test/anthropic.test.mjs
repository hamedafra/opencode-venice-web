import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANTHROPIC_MODEL_PREFIX,
  anthropicModelList,
  anthropicToOpenAI,
  openaiChunksToAnthropicMessage,
  openaiChunksToAnthropicSSE,
  resolveAnthropicModel,
  toAnthropicModelId,
} from '../src/lib/anthropic.mjs'
import { DEFAULT_MODEL } from '../src/lib/models.mjs'

test('anthropicModelList exposes all Venice models with neutral claude-venice-<hex> IDs, free first then credit', () => {
  const list = anthropicModelList()
  assert.equal(list.has_more, false)
  assert.ok(list.data.length >= 120)
  assert.ok(list.data.every((m) => /^claude-venice-[0-9a-f]{8}$/.test(m.id)))
  assert.equal(list.data[0].id, toAnthropicModelId('deepseek-v4-1-flash'))
  assert.equal(list.data[0].display_name, 'DeepSeek V4.1 Flash (1017) (free)')
  const firstCredit = list.data.findIndex((m) => m.credit)
  const lastFree = list.data.findLastIndex((m) => !m.credit)
  assert.ok(lastFree >= 0 && firstCredit > lastFree)
  assert.match(list.data[firstCredit].display_name, /\(credit\)$/)
})

test('resolveAnthropicModel maps claude-* names to free Venice models by default and unwraps claude-venice-<hex>', () => {
  assert.equal(resolveAnthropicModel('claude-opus-5-5'), DEFAULT_MODEL)
  assert.equal(resolveAnthropicModel('claude-sonnet-4-6'), DEFAULT_MODEL)
  assert.equal(resolveAnthropicModel('claude-haiku-4-5-20251001'), DEFAULT_MODEL)
  // opaque claude-venice-<hex> IDs from the Claude Desktop dropdown map 1:1
  assert.equal(resolveAnthropicModel(toAnthropicModelId('deepseek-v4-1-flash')), 'deepseek-v4-1-flash')
  assert.equal(resolveAnthropicModel(toAnthropicModelId('z-ai-glm-5-3-flash')), 'z-ai-glm-5-3-flash')
  assert.equal(resolveAnthropicModel(toAnthropicModelId('zai-org-glm-5.2')), 'zai-org-glm-5.2')
  assert.equal(resolveAnthropicModel(toAnthropicModelId('claude-opus-5-5')), 'claude-opus-5-5')
  // explicit non-claude Venice models pass straight through
  assert.equal(resolveAnthropicModel('deepseek-v4-1-flash'), 'deepseek-v4-1-flash')
  assert.equal(resolveAnthropicModel('qwen-3-8-27b'), 'qwen-3-8-27b')
  // explicit credit: prefix unlocks credit claude models intentionally
  assert.equal(resolveAnthropicModel('credit:claude-opus-5-5'), 'claude-opus-5-5')
})

test('anthropicToOpenAI converts system blocks, tool_use, tool_result, images, and tools', () => {
  const out = anthropicToOpenAI({
    model: 'claude-sonnet-4-6',
    stream: true,
    system: [{ type: 'text', text: 'System A' }, { type: 'text', text: 'System B' }],
    thinking: { type: 'enabled', budget_tokens: 4000 },
    tools: [
      { name: 'Bash', description: 'Run bash', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
      { type: 'web_search_20250305', name: 'web_search' }, // server tool without input_schema: skipped
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal thought' },
          { type: 'text', text: 'Running command' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt' },
          { type: 'text', text: 'Now summarize' },
        ],
      },
    ],
  })

  assert.equal(out.model, DEFAULT_MODEL)
  assert.equal(out.stream, true)
  assert.equal(out.reasoning_effort, 'high')
  assert.equal(out.tools.length, 1)
  assert.equal(out.tools[0].function.name, 'Bash')
  assert.equal(out.messages[0].role, 'system')
  assert.equal(out.messages[0].content, 'System A\nSystem B')
  assert.equal(Array.isArray(out.messages[1].content), true)
  assert.equal(out.messages[1].content[1].image_url.url, 'data:image/png;base64,AAAA')
  assert.equal(out.messages[2].role, 'assistant')
  assert.equal(out.messages[2].tool_calls[0].function.name, 'Bash')
  assert.equal(out.messages[3].role, 'tool')
  assert.equal(out.messages[3].tool_call_id, 'toolu_1')
  assert.equal(out.messages[4].role, 'user')
  assert.equal(out.messages[4].content, 'Now summarize')
})

async function* fakeChunks(list) {
  for (const item of list) yield item
}

test('openaiChunksToAnthropicSSE streams thinking, text, and tool_use frames', async () => {
  const chunks = fakeChunks([
    { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { choices: [{ delta: { reasoning_content: 'plan...' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'Checking' }, finish_reason: null }] },
    {
      choices: [
        {
          delta: {
            content: '',
            tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 7 } },
  ])

  const frames = []
  for await (const frame of openaiChunksToAnthropicSSE(chunks, { model: 'claude-opus-5-5', inputTokens: 10 })) {
    frames.push(frame)
  }
  const joined = frames.join('')
  assert.match(joined, /event: message_start/)
  assert.match(joined, /"thinking_delta","thinking":"plan\.\.\."/)
  assert.match(joined, /"text_delta","text":"Checking"/)
  assert.match(joined, /"type":"tool_use","id":"call_1","name":"Bash"/)
  assert.match(joined, /"stop_reason":"tool_use"/)
  assert.match(joined, /event: message_stop/)
})

test('openaiChunksToAnthropicMessage builds non-streaming Message JSON', async () => {
  const chunks = fakeChunks([
    { choices: [{ delta: { content: 'pong' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
  ])
  const msg = await openaiChunksToAnthropicMessage(chunks, { model: 'claude-sonnet-4-6', inputTokens: 5 })
  assert.equal(msg.type, 'message')
  assert.equal(msg.model, 'claude-sonnet-4-6')
  assert.equal(msg.stop_reason, 'end_turn')
  assert.deepEqual(msg.content, [{ type: 'text', text: 'pong' }])
  assert.deepEqual(msg.usage, { input_tokens: 5, output_tokens: 2 })
})
