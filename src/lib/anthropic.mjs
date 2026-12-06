/**
 * Anthropic Messages API adapter (`/v1/messages`, `/v1/messages/count_tokens`)
 * for Claude Code CLI and Claude Desktop Third-Party Inference (Gateway).
 *
 * Translates Anthropic request bodies into the internal OpenAI-shaped body used
 * by `toVeniceRequest()` / `openaiChunks()`, and translates the resulting chunks
 * back into Anthropic SSE events or a single Anthropic Message JSON object.
 *
 * Credit safety: Claude Code and Claude Desktop send `claude-*` model names by
 * default. Even though paid `claude-*` models exist in `MODELS`, this adapter
 * maps `claude-*` names to FREE Venice web models unless the caller explicitly
 * opts in with `VENICE_WEB_ANTHROPIC_ALLOW_CREDIT=1` or a `credit:<model>` prefix.
 */
import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_MODEL, MODELS } from './models.mjs'

const defaultMainModel = () => process.env.VENICE_WEB_ANTHROPIC_MODEL || DEFAULT_MODEL
const defaultSmallModel = () => process.env.VENICE_WEB_ANTHROPIC_SMALL_MODEL || DEFAULT_MODEL
const allowCreditClaude = () => process.env.VENICE_WEB_ANTHROPIC_ALLOW_CREDIT === '1'

/**
 * Prefix used for `/v1/models` responses to Anthropic clients (such as Claude
 * Desktop Gateway). Claude Desktop filters `/v1/models` by `id` (requiring a
 * `claude-` prefix and dropping IDs containing third-party model family names
 * like `deepseek`, `glm`, `qwen`, `gemini`, `gpt`, etc.). Using a deterministic
 * hex suffix `claude-venice-<8 hex chars>` keeps every model visible in order
 * with its real `display_name` while remaining stable across list updates.
 */
export const ANTHROPIC_MODEL_PREFIX = 'claude-venice-'
const LEGACY_PREFIX = 'claude-venice--'

export function toAnthropicModelId(veniceId) {
  const hash = createHash('sha256').update(String(veniceId)).digest('hex').slice(0, 8)
  return `${ANTHROPIC_MODEL_PREFIX}${hash}`
}

const ANTHROPIC_ID_MAP = new Map(
  Object.keys(MODELS)
    .filter((id) => id !== 'deepseek-v4-1-flash-free')
    .map((id) => [toAnthropicModelId(id), id]),
)

/**
 * Builds an Anthropic-shaped `/v1/models` list exposing all active Venice models
 * with stable `claude-venice-<hex>` IDs (free models first, labeled `(free)`,
 * followed by credit models labeled `(credit)`).
 */
export function anthropicModelList() {
  const data = Object.entries(MODELS)
    .filter(([id]) => id !== 'deepseek-v4-1-flash-free')
    .map(([id, model]) => {
      const displayName = model.credit ? model.name : model.name.replace(/\s*\(web\)$/i, ' (free)')
      return {
        id: toAnthropicModelId(id),
        type: 'model',
        object: 'model',
        display_name: displayName,
        name: displayName,
        created_at: '2026-01-01T00:00:00Z',
        context_length: model.context,
        credit: !!model.credit,
      }
    })
  return {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: false,
  }
}

/**
 * Resolves an incoming Anthropic `model` string to a model ID in `MODELS`.
 * - `claude-venice-<hex>` (picked from the Gateway dropdown) maps 1:1
 * - Built-in `claude-*` names (background Haiku calls, default Opus/Sonnet) map
 *   to free Venice models unless `VENICE_WEB_ANTHROPIC_ALLOW_CREDIT=1`
 */
export function resolveAnthropicModel(requested) {
  const raw = String(requested ?? '').trim()
  if (!raw) return defaultMainModel()

  const mapped = ANTHROPIC_ID_MAP.get(raw)
  if (mapped && MODELS[mapped]) return mapped

  if (raw.startsWith(LEGACY_PREFIX)) {
    const id = raw.slice(LEGACY_PREFIX.length).trim()
    if (MODELS[id]) return id
  }

  if (raw.startsWith('credit:')) {
    const id = raw.slice('credit:'.length).trim()
    if (MODELS[id]) return id
  }

  const isClaudeName = /^claude[-_]/i.test(raw)
  if (!isClaudeName && MODELS[raw]) return raw

  if (isClaudeName) {
    if (allowCreditClaude() && MODELS[raw]) return raw
    if (/haiku/i.test(raw)) {
      const small = defaultSmallModel()
      return MODELS[small] ? small : DEFAULT_MODEL
    }
    const main = defaultMainModel()
    return MODELS[main] ? main : DEFAULT_MODEL
  }

  // Fallback for unknown aliases (e.g. `sonnet`, `opus`, `haiku`, `default`)
  if (/haiku/i.test(raw)) {
    const small = defaultSmallModel()
    return MODELS[small] ? small : DEFAULT_MODEL
  }
  const main = defaultMainModel()
  return MODELS[main] ? main : DEFAULT_MODEL
}

/** Joins text blocks from Anthropic's `system` or `tool_result.content`. */
function flattenText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push('[image]')
  }
  return parts.join('\n')
}

/** Converts an Anthropic image block to an OpenAI `image_url` content part. */
function toImagePart(block) {
  const src = block?.source
  if (!src) return null
  if (src.type === 'base64' && src.media_type && src.data) {
    return { type: 'image_url', image_url: { url: `data:${src.media_type};base64,${src.data}` } }
  }
  if (src.type === 'url' && typeof src.url === 'string') {
    return { type: 'text', text: `[image: ${src.url}]` }
  }
  return null
}

/** Converts Anthropic `tool_choice` to OpenAI `tool_choice`. */
function convertToolChoice(choice) {
  if (!choice || typeof choice !== 'object') return undefined
  if (choice.type === 'auto') return 'auto'
  if (choice.type === 'any') return 'required'
  if (choice.type === 'none') return 'none'
  if (choice.type === 'tool' && typeof choice.name === 'string') {
    return { type: 'function', function: { name: choice.name } }
  }
  return undefined
}

/**
 * Converts an Anthropic Messages API request body into an OpenAI Chat
 * Completions request body accepted by `toVeniceRequest()` and `openaiChunks()`.
 */
export function anthropicToOpenAI(body) {
  if (!body || typeof body !== 'object') throw new Error('request body must be a JSON object')
  const messages = []

  const sysText = flattenText(body.system).trim()
  if (sysText) messages.push({ role: 'system', content: sysText })

  for (const msg of body.messages ?? []) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue

    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content })
      continue
    }
    if (!Array.isArray(msg.content)) continue

    if (msg.role === 'user') {
      const toolResults = []
      const userParts = []
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'tool_result') {
          const text = flattenText(block.content)
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
            content: block.is_error ? `[error] ${text}` : text,
          })
        } else if (block.type === 'text' && typeof block.text === 'string') {
          userParts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          const img = toImagePart(block)
          if (img) userParts.push(img)
        }
      }
      // Tool results must immediately follow the assistant's tool_use turn.
      for (const tr of toolResults) messages.push(tr)
      if (userParts.length) {
        const hasImage = userParts.some((p) => p.type === 'image_url')
        messages.push({
          role: 'user',
          content: hasImage ? userParts : userParts.map((p) => p.text).join('\n'),
        })
      }
      continue
    }

    // assistant turn
    const textParts = []
    const toolCalls = []
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: block.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        })
      }
      // `thinking` / `redacted_thinking` blocks are omitted from re-serialized history.
    }
    const assistantMsg = { role: 'assistant', content: textParts.join('\n') }
    if (toolCalls.length) assistantMsg.tool_calls = toolCalls
    messages.push(assistantMsg)
  }

  // Convert standard client tools; skip Anthropic server-only built-ins without input_schema.
  const tools = []
  for (const tool of body.tools ?? []) {
    if (!tool || typeof tool !== 'object') continue
    if (typeof tool.name !== 'string' || !tool.input_schema) continue
    tools.push({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.input_schema,
      },
    })
  }

  const openaiBody = {
    model: resolveAnthropicModel(body.model),
    messages,
    stream: body.stream === true,
  }
  if (tools.length) openaiBody.tools = tools
  const toolChoice = convertToolChoice(body.tool_choice)
  if (toolChoice !== undefined) openaiBody.tool_choice = toolChoice
  if (typeof body.temperature === 'number') openaiBody.temperature = body.temperature
  if (typeof body.top_p === 'number') openaiBody.top_p = body.top_p
  if (typeof body.max_tokens === 'number') openaiBody.max_tokens = body.max_tokens

  if (body.thinking?.type === 'disabled') {
    openaiBody.reasoning_effort = 'none'
  } else if (body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive') {
    openaiBody.reasoning_effort = 'high'
  }

  return openaiBody
}

/** Parses a JSON tool-arguments string into a plain object for Anthropic `tool_use.input`. */
function parseToolInput(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed }
  } catch {
    return {}
  }
}

/** Formats one Anthropic SSE event frame. */
export function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * Converts an async iterable of OpenAI completion chunks (from `openaiChunks`)
 * into Anthropic Messages API SSE frames (`message_start`, `content_block_*`,
 * `message_delta`, `message_stop`).
 */
export async function* openaiChunksToAnthropicSSE(chunks, { model, inputTokens = 0 } = {}) {
  const id = `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`
  yield sseFrame('message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  })

  let blockIndex = 0
  let activeBlock = null // { type: 'thinking' | 'text', index: number }
  let stopReason = 'end_turn'
  let outputTokens = 0

  const closeActive = () => {
    if (!activeBlock) return null
    const closed = sseFrame('content_block_stop', { type: 'content_block_stop', index: activeBlock.index })
    activeBlock = null
    return closed
  }

  for await (const part of chunks) {
    if (!part) continue
    if (part.usage?.completion_tokens != null) outputTokens = part.usage.completion_tokens
    const choice = part.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      if (activeBlock?.type !== 'thinking') {
        const closed = closeActive()
        if (closed) yield closed
        activeBlock = { type: 'thinking', index: blockIndex++ }
        yield sseFrame('content_block_start', {
          type: 'content_block_start',
          index: activeBlock.index,
          content_block: { type: 'thinking', thinking: '' },
        })
      }
      yield sseFrame('content_block_delta', {
        type: 'content_block_delta',
        index: activeBlock.index,
        delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
      })
    }

    if (typeof delta.content === 'string' && delta.content) {
      if (activeBlock?.type !== 'text') {
        const closed = closeActive()
        if (closed) yield closed
        activeBlock = { type: 'text', index: blockIndex++ }
        yield sseFrame('content_block_start', {
          type: 'content_block_start',
          index: activeBlock.index,
          content_block: { type: 'text', text: '' },
        })
      }
      yield sseFrame('content_block_delta', {
        type: 'content_block_delta',
        index: activeBlock.index,
        delta: { type: 'text_delta', text: delta.content },
      })
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      const closed = closeActive()
      if (closed) yield closed
      for (const call of delta.tool_calls) {
        const idx = blockIndex++
        const toolId = call.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 20)}`
        const name = call.function?.name || 'unknown'
        const argsJson = JSON.stringify(parseToolInput(call.function?.arguments))
        yield sseFrame('content_block_start', {
          type: 'content_block_start',
          index: idx,
          content_block: { type: 'tool_use', id: toolId, name, input: {} },
        })
        yield sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'input_json_delta', partial_json: argsJson },
        })
        yield sseFrame('content_block_stop', { type: 'content_block_stop', index: idx })
      }
      stopReason = 'tool_use'
    }

    if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use'
    else if (choice.finish_reason === 'length') stopReason = 'max_tokens'
  }

  const closed = closeActive()
  if (closed) yield closed

  yield sseFrame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  })
  yield sseFrame('message_stop', { type: 'message_stop' })
}

/** Collects OpenAI chunks into a single non-streaming Anthropic Message JSON object. */
export async function openaiChunksToAnthropicMessage(chunks, { model, inputTokens = 0 } = {}) {
  let thinking = ''
  let text = ''
  const toolUses = []
  let stopReason = 'end_turn'
  let outputTokens = 0

  for await (const part of chunks) {
    if (!part) continue
    if (part.usage?.completion_tokens != null) outputTokens = part.usage.completion_tokens
    const choice = part.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}
    if (typeof delta.reasoning_content === 'string') thinking += delta.reasoning_content
    if (typeof delta.content === 'string') text += delta.content
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        toolUses.push({
          type: 'tool_use',
          id: call.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
          name: call.function?.name || 'unknown',
          input: parseToolInput(call.function?.arguments),
        })
      }
      stopReason = 'tool_use'
    }
    if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use'
    else if (choice.finish_reason === 'length') stopReason = 'max_tokens'
  }

  const content = []
  if (thinking) content.push({ type: 'thinking', thinking })
  if (text || !toolUses.length) content.push({ type: 'text', text })
  content.push(...toolUses)

  return {
    id: `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  }
}
