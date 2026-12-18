import { describe, it, expect, vi } from 'vitest'
import { createVeniceCaptioner } from './venice.js'
import { VENICE_CAPTION_PROMPT } from '../constants.js'

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response
const reply = (content: string | null) => json({ choices: [{ message: { content } }] })

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

function make(response: Response, model?: string) {
  const fetchFn = vi.fn().mockResolvedValue(response)
  return { captioner: createVeniceCaptioner('key-123', { fetchFn, model }), fetchFn }
}

describe('createVeniceCaptioner', () => {
  it('sends the image as a base64 data URL in a chat completion and returns the text', async () => {
    const { captioner, fetchFn } = make(reply('  woman, from behind, hood up  '))
    expect(await captioner.caption(JPEG)).toBe('woman, from behind, hood up')

    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('https://api.venice.ai/api/v1/chat/completions')
    expect(init.headers.Authorization).toBe('Bearer key-123')
    const body = JSON.parse(init.body)
    expect(body.model).toBe('glm-5-3-flash-uncensored')
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: VENICE_CAPTION_PROMPT },
          {
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${JPEG.toString('base64')}` },
          },
        ],
      },
    ])
    expect(body.venice_parameters).toEqual({
      disable_thinking: true,
      strip_thinking_response: true,
      include_venice_system_prompt: false,
    })
  })

  it('uses the configured model', async () => {
    const { captioner, fetchFn } = make(reply('x'), 'other-model')
    await captioner.caption(JPEG)
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).model).toBe('other-model')
  })

  it('labels PNG and WebP data correctly', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const webp = Buffer.from('RIFF....WEBP', 'ascii')
    for (const [image, mime] of [
      [png, 'image/png'],
      [webp, 'image/webp'],
    ] as const) {
      const { captioner, fetchFn } = make(reply('x'))
      await captioner.caption(image)
      const body = JSON.parse(fetchFn.mock.calls[0][1].body)
      expect(body.messages[0].content[1].image_url.url).toMatch(new RegExp(`^data:${mime};base64,`))
    }
  })

  it('removes a leaked <think> block', async () => {
    const { captioner } = make(reply('<think>hmm\nlet me see</think>\nwoman, standing'))
    expect(await captioner.caption(JPEG)).toBe('woman, standing')
  })

  it('throws with the API message on an HTTP error', async () => {
    const { captioner } = make(json({ error: { message: 'Insufficient balance' } }, 402))
    await expect(captioner.caption(JPEG)).rejects.toThrow(
      'Venice request failed (HTTP 402): Insufficient balance',
    )
  })

  it('throws when the reply has no text', async () => {
    await expect(make(reply('')).captioner.caption(JPEG)).rejects.toThrow('no caption')
    await expect(make(reply(null)).captioner.caption(JPEG)).rejects.toThrow('no caption')
    await expect(make(json({ choices: [] })).captioner.caption(JPEG)).rejects.toThrow('no caption')
  })
})
