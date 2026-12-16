import { describe, it, expect, vi } from 'vitest'
import { cleanTags, createPiapiCaptioner, withUniqueBytes } from './piapi.js'

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response

const IMAGE = Buffer.from('fake-image-bytes')

function makeCaptioner(responses: Response[], timeoutMs = 10_000, promptStyle?: string) {
  const fetchFn = vi.fn()
  for (const r of responses) fetchFn.mockResolvedValueOnce(r)
  const sleep = vi.fn().mockResolvedValue(undefined)
  const captioner = createPiapiCaptioner('key-123', {
    fetchFn,
    sleep,
    pollIntervalMs: 1,
    timeoutMs,
    promptStyle,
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
        caption_length: 'short',
      },
      config: {},
    })
    expect(fetchFn.mock.calls[1][0]).toBe('https://api.piapi.ai/api/v1/task/t1')
  })

  it('uses the configured prompt style and cleans tag lists', async () => {
    const { captioner, fetchFn } = makeCaptioner(
      [created, done('artist:onlyfans.com/x, meta:photograph, from_behind, hood_up, solo')],
      10_000,
      'Rule34 tag list',
    )
    expect(await captioner.caption(IMAGE)).toBe('from behind, hood up, solo')
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).input.prompt_style).toBe('Rule34 tag list')
  })

  it('leaves prose captions untouched, whatever commas they contain', async () => {
    const { captioner } = makeCaptioner([created, done('A woman, from behind, in a hood.')])
    expect(await captioner.caption(IMAGE)).toBe('A woman, from behind, in a hood.')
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

describe('cleanTags', () => {
  it('drops bookkeeping tags, case-insensitively, and replaces underscores', () => {
    expect(cleanTags('Artist:someone, meta:2021, source:x, looking_away, solo')).toBe(
      'looking away, solo',
    )
  })

  it('throws when nothing but bookkeeping tags is left', () => {
    expect(() => cleanTags('artist:a, meta:b')).toThrow('bookkeeping')
  })
})

describe('withUniqueBytes', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])

  it('inserts a comment segment right after the SOI marker and keeps the rest intact', () => {
    const out = withUniqueBytes(jpeg, 'abcd1234abcd1234')
    expect([...out.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xfe])
    expect(out.readUInt16BE(4)).toBe(18)
    expect(out.subarray(6, 22).toString('ascii')).toBe('abcd1234abcd1234')
    expect(out.subarray(22)).toEqual(jpeg.subarray(2))
  })

  it('gives every upload different bytes and a different base64 prefix', () => {
    const a = withUniqueBytes(jpeg).toString('base64')
    const b = withUniqueBytes(jpeg).toString('base64')
    expect(a).not.toBe(b)
    expect(a.slice(0, 24)).not.toBe(b.slice(0, 24))
  })

  it('leaves non-JPEG data alone', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])
    expect(withUniqueBytes(png)).toBe(png)
  })
})
