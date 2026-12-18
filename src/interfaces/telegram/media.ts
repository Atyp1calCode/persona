import type { ImageCaptioner } from '../../adapters/types.js'
import type { Logger } from '../../core/logger.js'
import {
  MEDIA_AGE_TERMS,
  MEDIA_CAPTION_CACHE_SIZE,
  MEDIA_WITHHELD_CAPTION,
  TELEGRAM_API_BASE_URL,
  TELEGRAM_FILE_DOWNLOAD_MAX_BYTES,
} from '../../constants.js'
import { extractFrame } from './video.js'

interface FileRef {
  file_id: string
  file_unique_id: string
  file_size?: number
}
type VideoRef = FileRef & { thumbnail?: FileRef }

/** The parts of a Telegram message that can carry something the bot can look at. */
export interface MessageWithMedia {
  photo?: FileRef[]
  video?: VideoRef
  animation?: VideoRef
  video_note?: VideoRef
}

export interface QuotedMedia {
  /** Human wording for the prompt, e.g. "a photo". */
  kind: string
  /** Stable across re-sends, so it keys the caption cache. */
  uniqueId: string
  fileId: string
  fileSize?: number
  isVideo: boolean
  /** Telegram's own preview image; the fallback when a frame can't be extracted. */
  thumbnailId?: string
}

/** Finds a photo or video in a (quoted) message; stickers and documents are not supported. */
export function findQuotedMedia(message: MessageWithMedia): QuotedMedia | undefined {
  const largest = message.photo?.at(-1)
  if (largest) {
    return {
      kind: 'a photo',
      uniqueId: largest.file_unique_id,
      fileId: largest.file_id,
      fileSize: largest.file_size,
      isVideo: false,
    }
  }
  const videos: [string, VideoRef | undefined][] = [
    ['a video', message.video],
    ['an animated GIF', message.animation],
    ['a video message', message.video_note],
  ]
  for (const [kind, v] of videos) {
    if (v) {
      return {
        kind,
        uniqueId: v.file_unique_id,
        fileId: v.file_id,
        fileSize: v.file_size,
        isVideo: true,
        thumbnailId: v.thumbnail?.file_id,
      }
    }
  }
  return undefined
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export interface TelegramFileApi {
  getFile(fileId: string): Promise<{ file_path?: string }>
}

export type MediaDescriber = (
  api: TelegramFileApi,
  media: QuotedMedia,
) => Promise<string | undefined>

export interface MediaDeps {
  fetchFn?: typeof fetch
  extractFrame?: (video: Buffer) => Promise<Buffer>
}

/**
 * Builds a function that describes a photo or video in words. Downloads happen here, on our
 * server, and only the image bytes go to the captioner — Telegram file URLs embed the bot
 * token and must never be handed to a third party. Videos are reduced to one frame (ffmpeg),
 * falling back to Telegram's thumbnail when ffmpeg is missing or the file is too big.
 * Returns undefined on failure (after logging) so the chat can carry on.
 */
export function createMediaDescriber(
  token: string,
  captioner: ImageCaptioner,
  logger: Logger,
  { fetchFn = fetch, extractFrame: frameOf = extractFrame }: MediaDeps = {},
): MediaDescriber {
  const cache = new Map<string, string>()
  // PiAPI was seen answering a new image with the previous image's caption, so the last
  // raw caption is kept to spot an identical answer for a different file.
  let previous: { uniqueId: string; raw: string } | undefined

  async function download(api: TelegramFileApi, fileId: string): Promise<Buffer> {
    const { file_path } = await api.getFile(fileId)
    if (!file_path) throw new Error('Telegram returned no file path')
    const res = await fetchFn(`${TELEGRAM_API_BASE_URL}/file/bot${token}/${file_path}`)
    if (!res.ok) throw new Error(`Telegram file download failed (HTTP ${res.status})`)
    return Buffer.from(await res.arrayBuffer())
  }

  async function imageFor(api: TelegramFileApi, media: QuotedMedia): Promise<Buffer | undefined> {
    if (!media.isVideo) return download(api, media.fileId)
    const tooBig = (media.fileSize ?? 0) > TELEGRAM_FILE_DOWNLOAD_MAX_BYTES
    if (!tooBig) {
      try {
        return await frameOf(await download(api, media.fileId))
      } catch {
        // No ffmpeg, undecodable video, or download refused: use the thumbnail instead.
      }
    }
    return media.thumbnailId ? download(api, media.thumbnailId) : undefined
  }

  return async (api, media) => {
    const cached = cache.get(media.uniqueId)
    if (cached) return cached
    let startedAt: number | undefined
    try {
      const image = await imageFor(api, media)
      if (!image) return undefined
      startedAt = Date.now()
      let raw = await captioner.caption(image)
      if (previous && previous.uniqueId !== media.uniqueId && raw === previous.raw) {
        logger.info(
          `media: captioner repeated the previous image's caption for ${media.kind}; retrying`,
        )
        raw = await captioner.caption(image)
        if (raw === previous.raw) {
          throw new Error("Captioner returned the previous image's caption again")
        }
      }
      previous = { uniqueId: media.uniqueId, raw }
      // Timing only: the caption itself describes the image, so it stays out of the log group.
      logger.info(
        `media: captioner captioned ${media.kind} in ${formatSeconds(Date.now() - startedAt)}`,
      )
      const withheld = MEDIA_AGE_TERMS.test(raw.replace(/_/g, ' '))
      // The flagged text itself is never logged or passed on; only the fixed notice is.
      if (withheld) logger.info(`media: caption of ${media.kind} withheld (possible minor)`)
      const caption = withheld ? MEDIA_WITHHELD_CAPTION : raw.replace(/\s+/g, ' ').trim()
      cache.set(media.uniqueId, caption)
      if (cache.size > MEDIA_CAPTION_CACHE_SIZE) cache.delete(cache.keys().next().value!)
      return caption
    } catch (err) {
      const after =
        startedAt === undefined
          ? ''
          : ` (captioner gave up after ${formatSeconds(Date.now() - startedAt)})`
      logger.error(`media: could not describe ${media.kind}${after}`, err)
      return undefined
    }
  }
}
