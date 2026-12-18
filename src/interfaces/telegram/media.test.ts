import { describe, it, expect, vi } from 'vitest'
import { createMediaDescriber, findQuotedMedia, type QuotedMedia } from './media.js'
import { MEDIA_WITHHELD_CAPTION } from '../../constants.js'

const ref = (id: string, size?: number) => ({
  file_id: id,
  file_unique_id: `u-${id}`,
  file_size: size,
})

describe('findQuotedMedia', () => {
  it('picks the largest photo size', () => {
    expect(findQuotedMedia({ photo: [ref('small'), ref('big')] })).toMatchObject({
      kind: 'a photo',
      fileId: 'big',
      uniqueId: 'u-big',
      isVideo: false,
    })
  })

  it('recognises videos, GIFs and video messages, keeping the thumbnail', () => {
    const video = { ...ref('v'), thumbnail: ref('vt') }
    expect(findQuotedMedia({ video })).toMatchObject({
      kind: 'a video',
      isVideo: true,
      thumbnailId: 'vt',
    })
    expect(findQuotedMedia({ animation: video })?.kind).toBe('an animated GIF')
    expect(findQuotedMedia({ video_note: video })?.kind).toBe('a video message')
  })

  it('returns undefined for plain text and unsupported media', () => {
    expect(findQuotedMedia({})).toBeUndefined()
  })
})

describe('createMediaDescriber', () => {
  const photo: QuotedMedia = { kind: 'a photo', uniqueId: 'u1', fileId: 'f1', isVideo: false }
  const video: QuotedMedia = {
    kind: 'a video',
    uniqueId: 'u2',
    fileId: 'f2',
    isVideo: true,
    thumbnailId: 't2',
  }

  function setup(overrides: { frame?: () => Promise<Buffer> } = {}) {
    const api = {
      getFile: vi.fn().mockImplementation(async (id: string) => ({ file_path: `files/${id}` })),
    }
    const fetchFn = vi.fn().mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          arrayBuffer: async () => Buffer.from('bytes'),
        }) as unknown as Response,
    )
    const captioner = { caption: vi.fn().mockResolvedValue('A  cat\non a sofa.') }
    const logger = { error: vi.fn(), info: vi.fn() }
    const extractFrame = vi.fn(overrides.frame ?? (async () => Buffer.from('frame')))
    const describe = createMediaDescriber('TOKEN', captioner, logger, { fetchFn, extractFrame })
    return { api, fetchFn, captioner, logger, extractFrame, describe }
  }

  it('downloads the photo on our side and captions the bytes, never a token URL', async () => {
    const { api, describe, captioner, fetchFn } = setup()
    expect(await describe(api, photo)).toBe('A cat on a sofa.')
    expect(fetchFn).toHaveBeenCalledWith('https://api.telegram.org/file/botTOKEN/files/f1')
    expect(captioner.caption).toHaveBeenCalledWith(Buffer.from('bytes'))
  })

  it('captions an extracted frame for videos', async () => {
    const { api, describe, captioner } = setup()
    await describe(api, video)
    expect(captioner.caption).toHaveBeenCalledWith(Buffer.from('frame'))
  })

  it('falls back to the thumbnail when frame extraction fails', async () => {
    const { api, describe, captioner } = setup({
      frame: async () => Promise.reject(new Error('no ffmpeg')),
    })
    expect(await describe(api, video)).toBe('A cat on a sofa.')
    expect(api.getFile).toHaveBeenLastCalledWith('t2')
    expect(captioner.caption).toHaveBeenCalledWith(Buffer.from('bytes'))
  })

  it('skips the download of oversized videos and uses the thumbnail', async () => {
    const { api, describe, extractFrame } = setup()
    await describe(api, { ...video, fileSize: 50 * 1024 * 1024 })
    expect(extractFrame).not.toHaveBeenCalled()
    expect(api.getFile).toHaveBeenCalledTimes(1)
    expect(api.getFile).toHaveBeenCalledWith('t2')
  })

  it('logs how long the captioner took, without the caption', async () => {
    const { api, describe, logger } = setup()
    await describe(api, photo)
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/^media: captioner captioned a photo in \d+\.\ds$/),
    )
    expect(logger.info.mock.calls[0][0]).not.toContain('cat')
  })

  it('reports how long the captioner ran when it fails', async () => {
    const { api, describe, captioner, logger } = setup()
    captioner.caption.mockRejectedValue(new Error('PiAPI down'))
    await describe(api, photo)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/captioner gave up after \d+\.\ds/),
      expect.any(Error),
    )
  })

  it.each([
    'a young girl in a school uniform',
    'loli, solo, standing',
    'child, 1girl',
    'a teenage girl',
  ])('withholds the caption instead of passing on "%s"', async (raw) => {
    const { api, describe, captioner, logger } = setup()
    captioner.caption.mockResolvedValue(raw)
    const result = await describe(api, photo)
    expect(result).toBe(MEDIA_WITHHELD_CAPTION)
    expect(logger.info).toHaveBeenCalledWith('media: caption of a photo withheld (possible minor)')
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(raw)
  })

  it('does not withhold ordinary adult descriptions', async () => {
    const { api, describe, captioner } = setup()
    captioner.caption.mockResolvedValue('woman, from behind, hood up, standing, solo')
    expect(await describe(api, photo)).toBe('woman, from behind, hood up, standing, solo')
  })

  it("retries once when a different image gets the previous image's caption", async () => {
    const { api, describe, captioner, logger } = setup()
    const other: QuotedMedia = { ...photo, uniqueId: 'u9', fileId: 'f9' }
    captioner.caption
      .mockResolvedValueOnce('first image: a cat')
      .mockResolvedValueOnce('first image: a cat') // stale answer for the second image
      .mockResolvedValueOnce('second image: a dog')
    expect(await describe(api, photo)).toBe('first image: a cat')
    expect(await describe(api, other)).toBe('second image: a dog')
    expect(captioner.caption).toHaveBeenCalledTimes(3)
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('repeated the previous'))
  })

  it('gives up when the stale caption comes back again', async () => {
    const { api, describe, captioner, logger } = setup()
    const other: QuotedMedia = { ...photo, uniqueId: 'u9', fileId: 'f9' }
    captioner.caption.mockResolvedValue('same caption every time')
    await describe(api, photo)
    expect(await describe(api, other)).toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not describe a photo'),
      expect.objectContaining({ message: expect.stringContaining('previous image') }),
    )
  })

  it('caches by unique file id so repeats cost one run', async () => {
    const { api, describe, captioner } = setup()
    await describe(api, photo)
    await describe(api, photo)
    expect(captioner.caption).toHaveBeenCalledTimes(1)
  })

  it('logs and returns undefined when captioning fails', async () => {
    const { api, describe, captioner, logger } = setup()
    captioner.caption.mockRejectedValue(new Error('PiAPI down'))
    expect(await describe(api, photo)).toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('media: could not describe a photo'),
      expect.any(Error),
    )
  })

  it('returns undefined for a video with no frame and no thumbnail', async () => {
    const { api, describe } = setup({ frame: async () => Promise.reject(new Error('x')) })
    expect(await describe(api, { ...video, thumbnailId: undefined })).toBeUndefined()
  })
})
