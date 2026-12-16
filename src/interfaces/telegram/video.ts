import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { VIDEO_FRAME_MAX_OFFSET_SECONDS, VIDEO_FRAME_TIMEOUT_MS } from '../../constants.js'

const run = promisify(execFile)

async function durationSeconds(file: string): Promise<number> {
  try {
    const { stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: VIDEO_FRAME_TIMEOUT_MS },
    )
    const seconds = Number(stdout.trim())
    return Number.isFinite(seconds) ? seconds : 0
  } catch {
    return 0
  }
}

/**
 * Grabs one JPEG frame from the middle of a video (capped, so long clips don't seek far).
 * A representative mid-clip frame beats the first one, which is often black or a title card.
 * Needs ffmpeg/ffprobe on PATH; rejects if they are missing or the video can't be decoded.
 */
export async function extractFrame(video: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'persona-frame-'))
  try {
    const input = join(dir, 'input.bin')
    const output = join(dir, 'frame.jpg')
    await writeFile(input, video)
    const offset = Math.min((await durationSeconds(input)) / 2, VIDEO_FRAME_MAX_OFFSET_SECONDS)
    await run(
      'ffmpeg',
      ['-v', 'error', '-ss', offset.toFixed(2), '-i', input, '-frames:v', '1', '-q:v', '3', output],
      { timeout: VIDEO_FRAME_TIMEOUT_MS },
    )
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
