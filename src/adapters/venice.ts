import type { ImageCaptioner } from './types.js'
import {
  VENICE_BASE_URL,
  DEFAULT_VENICE_MODEL,
  VENICE_TIMEOUT_MS,
  VENICE_MAX_TOKENS,
  VENICE_TEMPERATURE,
  VENICE_CAPTION_PROMPT,
} from '../constants.js'

export interface VeniceDeps {
  /** Injectable for testing. */
  fetchFn?: typeof fetch
  model?: string
  timeoutMs?: number
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[]
  error?: { message?: string } | string
}

function mimeType(image: Buffer): string {
  if (image[0] === 0x89 && image[1] === 0x50) return 'image/png'
  if (image.subarray(0, 4).toString('ascii') === 'RIFF') return 'image/webp'
  return 'image/jpeg'
}

/** Captions images with a vision chat model on Venice AI (OpenAI-style chat completions). */
export function createVeniceCaptioner(
  apiKey: string,
  { fetchFn = fetch, model = DEFAULT_VENICE_MODEL, timeoutMs = VENICE_TIMEOUT_MS }: VeniceDeps = {},
): ImageCaptioner {
  return {
    async caption(image) {
      const res = await fetchFn(`${VENICE_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model,
          temperature: VENICE_TEMPERATURE,
          max_tokens: VENICE_MAX_TOKENS,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: VENICE_CAPTION_PROMPT },
                {
                  type: 'image_url',
                  image_url: { url: `data:${mimeType(image)};base64,${image.toString('base64')}` },
                },
              ],
            },
          ],
          venice_parameters: {
            disable_thinking: true,
            strip_thinking_response: true,
            include_venice_system_prompt: false,
          },
        }),
      })
      const body = (await res.json().catch(() => ({}))) as ChatResponse
      if (!res.ok) {
        const reason = typeof body.error === 'string' ? body.error : body.error?.message
        throw new Error(`Venice request failed (HTTP ${res.status}): ${reason ?? 'no message'}`)
      }
      // Reasoning models can leak a <think> block; it is never part of the caption.
      const text = body.choices?.[0]?.message?.content
        ?.replace(/<think>[\s\S]*?<\/think>/g, '')
        .trim()
      if (!text) throw new Error('Venice returned no caption')
      return text
    },
  }
}
