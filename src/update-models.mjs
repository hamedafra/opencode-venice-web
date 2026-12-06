#!/usr/bin/env node
/**
 * Fetches the live venice.ai web app text-model catalogue using your signed-in
 * session and regenerates `src/lib/models.mjs` in place:
 * - Free models (`usesCredits: false`) first, sorted strongest-first
 * - Credit models (`usesCredits: true`) second, labeled `(credit)`
 * - Preserves `DEFAULT_MODEL`, `DEFAULT_SMALL_MODEL`, and image/edit models
 *
 *   node src/update-models.mjs             # update src/lib/models.mjs
 *   node src/update-models.mjs --dry-run   # preview diff without writing
 */
import { renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiBase } from './lib/config.mjs'
import { curlFetch } from './lib/curl.mjs'
import { log, warn } from './lib/log.mjs'
import { DEFAULT_MODEL, DEFAULT_SMALL_MODEL, MODELS } from './lib/models.mjs'
import { loadSession, mintToken } from './lib/venice.mjs'

const dryRun = process.argv.includes('--dry-run')
const modelsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'models.mjs')

/**
 * Preferred strongest-first ranking for known free Venice web models.
 * Any brand-new free model not yet listed here is placed near the top and
 * ordered by reasoning support, context length, and release date.
 */
const FREE_RANK = [
  'deepseek-v4-1-flash',
  'z-ai-glm-5-3-flash',
  'zai-org-glm-5.2',
  'nvidia-nemotron-3-ultra-550b-a55b',
  'deepseek-v4-1-flash-uncensored',
  'qwen3-coder-480b-a35b-instruct-turbo',
  'deepseek-ai-DeepSeek-V3.2',
  'qwen-3-8-27b',
  'qwen3-6-27b',
  'qwen3-vl-235b-a22b',
  'google-gemma-4-31b-it',
  'aion-labs-aion-3-0',
  'qwen3-5-35b-a3b',
  'nvidia-nemotron-3-5-lightning-30b-a3b',
  'google-gemma-4-26b-a4b-it',
  'olafangensan-glm-4.7-flash-heretic',
  'zai-org-glm-4.7-app',
  'e2ee-qwen3-8-27b',
  'e2ee-qwen3-6-35b-a3b',
  'aion-labs-aion-3-0-mini',
  'e2ee-qwen3-vl-30b-a3b-p',
  'e2ee-gemma-4-26b-a4b-uncensored-p',
  'venice-uncensored-1-2',
  'venice-uncensored-role-play',
  'e2ee-qwen-2-5-7b-p',
]
const freeRankIndex = new Map(FREE_RANK.map((id, i) => [id, i]))

function sortFree(models) {
  return [...models].sort((a, b) => {
    const ra = freeRankIndex.get(a.id)
    const rb = freeRankIndex.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    // Unknown (newly released) free models rank right after the top-5 flagships
    const newRank = 5.5
    const effA = ra ?? newRank
    const effB = rb ?? newRank
    if (effA !== effB) return effA - effB
    if (Boolean(b.supportsReasoning) !== Boolean(a.supportsReasoning)) {
      return b.supportsReasoning ? 1 : -1
    }
    const ctxDiff = (b.maxContextLength ?? 0) - (a.maxContextLength ?? 0)
    if (ctxDiff !== 0) return ctxDiff
    return String(b.releasedAt ?? '').localeCompare(String(a.releasedAt ?? ''))
  })
}

function toEntry(m, credit) {
  let baseName = String(m.friendly_name || m.id).trim()
  if (m.id.startsWith('e2ee-') && !/\bTEE\b/i.test(baseName)) baseName = `${baseName} TEE`
  const suffix = credit ? '(credit)' : '(web)'
  const name = baseName.endsWith(suffix) ? baseName : `${baseName} ${suffix}`
  return {
    name,
    context: Number(m.maxContextLength) || 128000,
    output: Number(m.maxResponseTokens) || 16384,
    reasoning: Boolean(m.supportsReasoning),
    // Every Venice web model accepts multipart images through the proxy.
    vision: true,
    credit: Boolean(credit),
  }
}

function formatLine(id, entry) {
  return `  ${JSON.stringify(id)}: { name: ${JSON.stringify(entry.name)}, context: ${entry.context}, output: ${entry.output}, reasoning: ${entry.reasoning}, vision: ${entry.vision}, credit: ${entry.credit} },`
}

async function main() {
  const session = await loadSession()
  const token = await mintToken(session)
  const url = `${apiBase}/api/app/models`
  const res = await curlFetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      cookie: session.cookies,
      'user-agent': session.userAgent,
      origin: 'https://venice.ai',
      referer: 'https://venice.ai/',
    },
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`${url} returned HTTP ${res.status}: ${body.slice(0, 200)}`)
  }
  const data = await res.json()
  const rawText = (data.text?.models ?? []).filter((m) => m?.id && m.active && !m.offline && !m.staffOnly)
  if (!rawText.length) throw new Error('Venice returned 0 active text models')

  const freeModels = sortFree(rawText.filter((m) => !m.usesCredits))
  const creditModels = rawText.filter((m) => m.usesCredits)

  const nextEntries = []
  const seen = new Set()
  for (const m of freeModels) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    nextEntries.push([m.id, toEntry(m, false)])
  }
  // Keep legacy alias for backwards compatibility with existing configs/tests.
  if (!seen.has('deepseek-v4-1-flash-free')) {
    seen.add('deepseek-v4-1-flash-free')
    nextEntries.push([
      'deepseek-v4-1-flash-free',
      {
        name: 'DeepSeek V4.1 Flash Uncensored Legacy (web)',
        context: 524288,
        output: 131072,
        reasoning: true,
        vision: true,
        credit: false,
      },
    ])
  }
  for (const m of creditModels) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    nextEntries.push([m.id, toEntry(m, true)])
  }

  const prevIds = new Set(Object.keys(MODELS))
  const nextIds = new Set(nextEntries.map(([id]) => id))
  const added = [...nextIds].filter((id) => !prevIds.has(id))
  const removed = [...prevIds].filter((id) => !nextIds.has(id))

  const defaultModel = nextIds.has(DEFAULT_MODEL) ? DEFAULT_MODEL : (freeModels[0]?.id ?? nextEntries[0][0])
  const defaultSmall = nextIds.has(DEFAULT_SMALL_MODEL) ? DEFAULT_SMALL_MODEL : defaultModel

  const freeLines = nextEntries.filter(([, e]) => !e.credit).map(([id, e]) => formatLine(id, e))
  const creditLines = nextEntries.filter(([, e]) => e.credit).map(([id, e]) => formatLine(id, e))

  const output = `/**
 * All active text models from venice.ai web catalogue:
 * - Free models first (\`credit: false\`, sorted strongest-first, no credits spent on web/Pro plan)
 * - Paid credit models next (\`credit: true\`, labeled \`(credit)\`)
 *
 * Refresh anytime with: \`node src/update-models.mjs\`
 */
export const MODELS = {
  // --- Free models (usesCredits: false), strongest first ---
${freeLines.join('\n')}

  // --- Credit models (usesCredits: true) ---
${creditLines.join('\n')}
}

/** Default model, used by the installer and \`sync --default\`. */
export const DEFAULT_MODEL = ${JSON.stringify(defaultModel)}

/** Cheap model for titles/summaries. */
export const DEFAULT_SMALL_MODEL = ${JSON.stringify(defaultSmall)}

export const modelIds = Object.keys(MODELS)

export const IMAGE_MODELS = {
  'z-image-turbo': { name: 'Z-Image Turbo' },
  chroma: { name: 'Chroma' },
  'wai-illu': { name: 'Anime (WAI)' },
}

export const DEFAULT_IMAGE_MODEL = 'z-image-turbo'

export const EDIT_MODELS = {
  'firered-image-edit': { name: 'FireRed' },
  'qwen-edit-uncensored': { name: 'Qwen Edit Uncensored' },
}

export const DEFAULT_EDIT_MODEL = 'firered-image-edit'
`

  log(`fetched ${freeModels.length} free + ${creditModels.length} credit active Venice models`)
  if (added.length) log(`  + added (${added.length}): ${added.join(', ')}`)
  if (removed.length) warn(`  - removed (${removed.length}): ${removed.join(', ')}`)
  if (!added.length && !removed.length) log('  = model IDs unchanged (order/metadata refreshed)')

  if (dryRun) {
    log('dry-run: no files written')
    return
  }

  const tmp = `${modelsPath}.tmp`
  writeFileSync(tmp, output)
  renameSync(tmp, modelsPath)
  log(`updated ${modelsPath}`)
}

main().catch((error) => {
  console.error('update-models failed:', error.message)
  process.exit(1)
})
