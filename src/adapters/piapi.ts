import { randomBytes } from 'node:crypto'
import type { ImageCaptioner } from './types.js'
import {
  PIAPI_BASE_URL,
  PIAPI_MODEL,
  PIAPI_TASK_TYPE,
  PIAPI_PROMPT_STYLE,
  PIAPI_CAPTION_LENGTH,
  PIAPI_POLL_INTERVAL_MS,
  PIAPI_TIMEOUT_MS,
} from '../constants.js'

export interface PiapiDeps {
  /** Injectable for testing. */
  fetchFn?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  timeoutMs?: number
  /** One of PIAPI_PROMPT_STYLES; defaults to prose descriptions. */
  promptStyle?: string
}

interface TaskResponse {
  code?: number
  message?: string
  data?: {
    task_id?: string
    status?: string
    output?: { text?: string } | null
    error?: { code?: number; message?: string; raw_message?: string } | null
  }
}

/**
 * Inserts a random JPEG comment right after the start-of-image marker, so every upload has
 * unique bytes (and a unique base64 prefix) while the picture itself is unchanged. PiAPI has
 * been seen returning one image's caption for a different image; this defeats a result cache
 * keyed on the file's content. Non-JPEG input is returned as-is.
 */
export function withUniqueBytes(image: Buffer, nonce = randomBytes(8).toString('hex')): Buffer {
  if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8) return image
  const comment = Buffer.from(nonce, 'ascii')
  const header = Buffer.from([0xff, 0xfe, 0, 0])
  header.writeUInt16BE(comment.length + 2, 2)
  return Buffer.concat([image.subarray(0, 2), header, comment, image.subarray(2)])
}

// Booru tag lists carry bookkeeping tags: "artist:" and "meta:" often hold a watermark's text,
// which can be a real creator's name or handle. Those must not reach the chat or the logs.
const BOOKKEEPING_TAG = /^(artist|meta|copyright|character|species|source):/i

/** Turns "from_behind, artist:x, hood_up" into "from behind, hood up", dropping bookkeeping tags. */
export function cleanTags(tags: string): string {
  const cleaned = tags
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag && !BOOKKEEPING_TAG.test(tag))
    .map((tag) => tag.replace(/_/g, ' '))
    .join(', ')
  if (!cleaned) throw new Error('PiAPI returned only bookkeeping tags, no description')
  return cleaned
}

/** Captions images with JoyCaption through PiAPI (an uncensored captioner, ~$0.01 per run). */
export function createPiapiCaptioner(
  apiKey: string,
  {
    fetchFn = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollIntervalMs = PIAPI_POLL_INTERVAL_MS,
    timeoutMs = PIAPI_TIMEOUT_MS,
    promptStyle = PIAPI_PROMPT_STYLE,
  }: PiapiDeps = {},
): ImageCaptioner {
  async function request(
    url: string,
    init: RequestInit,
  ): Promise<NonNullable<TaskResponse['data']>> {
    const res = await fetchFn(url, init)
    const body = (await res.json().catch(() => ({}))) as TaskResponse
    if (!res.ok || (body.code !== undefined && body.code !== 200) || !body.data) {
      throw new Error(`PiAPI request failed (HTTP ${res.status}): ${body.message ?? 'no message'}`)
    }
    return body.data
  }

  return {
    async caption(image) {
      const created = await request(`${PIAPI_BASE_URL}/task`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: PIAPI_MODEL,
          task_type: PIAPI_TASK_TYPE,
          input: {
            image: withUniqueBytes(image).toString('base64'),
            prompt_style: promptStyle,
            caption_length: PIAPI_CAPTION_LENGTH,
          },
          config: {},
        }),
      })
      const taskId = created.task_id
      if (!taskId) throw new Error('PiAPI did not return a task id')

      // The docs only show "pending" and "completed"; any other status is treated as "still
      // running" until it completes, reports an error, or the deadline passes.
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        await sleep(pollIntervalMs)
        const task = await request(`${PIAPI_BASE_URL}/task/${taskId}`, {
          headers: { 'x-api-key': apiKey },
        })
        const status = task.status?.toLowerCase()
        if (status === 'completed') {
          const text = task.output?.text?.trim()
          if (!text) throw new Error(`PiAPI task ${taskId} completed with no caption`)
          return /tag list/i.test(promptStyle) ? cleanTags(text) : text
        }
        if (status === 'failed' || (task.error?.code && task.error.code !== 0)) {
          const reason = task.error?.message || task.error?.raw_message || status
          throw new Error(`PiAPI task ${taskId} failed: ${reason}`)
        }
      }
      throw new Error(`PiAPI task ${taskId} did not finish within ${timeoutMs / 1000}s`)
    },
  }
}
