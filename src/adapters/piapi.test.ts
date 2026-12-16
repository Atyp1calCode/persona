import { describe, it, expect, vi } from 'vitest'
import { createPiapiCaptioner } from './piapi.js'

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response

const IMAGE = Buffer.from('fake-image-bytes')

function makeCaptioner(responses: Response[], timeoutMs = 10_000) {
  const fetchFn = vi.fn()
  for (const r of responses) fetchFn.mockResolvedValueOnce(r)
  const sleep = vi.fn().mockResolvedValue(undefined)
  const captioner = createPiapiCaptioner('key-123', {
    fetchFn,
    sleep,
    pollIntervalMs: 1,
    timeoutMs,
  })
  return { captioner, fetchFn, sleep }
}

const created = json({ code: 200, data: { task_id: 't1', status: 'pending' }, message: 'success' })
const done = (text: string) =>
  json({ code: 200, data: { task_id: 't1', status: 'completed', output: { text } } })

describe('createPiapiCaptioner', () => {
  it('creates a task with the image as base64, then returns the finished caption', async () => {
    const { captioner, fetchFn } = makeCaptioner([created, done('  A cat on a sofa.  ')])
    expect(await captioner.caption(IMAGE)).toBe('A cat on a sofa.')

    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('https://api.piapi.ai/api/v1/task')
    expect(init.headers['x-api-key']).toBe('key-123')
    expect(JSON.parse(init.body)).toEqual({
      model: 'Qubico/joycaption',
      task_type: 'joycaption-beta-one',
      input: {
        image: IMAGE.toString('base64'),
        prompt_style: 'Descriptive',
        caption_length: 'medium',
      },
      config: {},
    })
    expect(fetchFn.mock.calls[1][0]).toBe('https://api.piapi.ai/api/v1/task/t1')
  })

  it('keeps polling while the task is still running', async () => {
    const running = json({ code: 200, data: { task_id: 't1', status: 'processing' } })
    const { captioner, fetchFn, sleep } = makeCaptioner([created, running, running, done('ok')])
    expect(await captioner.caption(IMAGE)).toBe('ok')
    expect(fetchFn).toHaveBeenCalledTimes(4)
    expect(sleep).toHaveBeenCalledTimes(3)
  })

  it('throws with the provider message when task creation is rejected', async () => {
    const { captioner } = makeCaptioner([json({ code: 401, message: 'invalid key' }, 401)])
    await expect(captioner.caption(IMAGE)).rejects.toThrow('invalid key')
  })

  it('throws when the task reports failure', async () => {
    const failed = json({
      code: 200,
      data: { task_id: 't1', status: 'failed', error: { code: 10000, message: 'bad image' } },
    })
    const { captioner } = makeCaptioner([created, failed])
    await expect(captioner.caption(IMAGE)).rejects.toThrow('bad image')
  })

  it('throws when a completed task has no caption', async () => {
    const { captioner } = makeCaptioner([created, done('   ')])
    await expect(captioner.caption(IMAGE)).rejects.toThrow('no caption')
  })

  it('gives up when the task does not finish in time', async () => {
    const running = json({ code: 200, data: { task_id: 't1', status: 'processing' } })
    const fetchFn = vi.fn().mockResolvedValueOnce(created).mockResolvedValue(running)
    const captioner = createPiapiCaptioner('k', {
      fetchFn,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      pollIntervalMs: 1,
      timeoutMs: 30,
    })
    await expect(captioner.caption(IMAGE)).rejects.toThrow('did not finish')
  })
})
