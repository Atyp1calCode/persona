import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractFrame } from './video.js'

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Runs against the real ffmpeg when it is installed; skipped (not failed) where it is not.
describe.skipIf(!hasFfmpeg())('extractFrame', () => {
  function makeVideo(seconds: number): Buffer {
    const dir = mkdtempSync(join(tmpdir(), 'persona-test-'))
    try {
      const file = join(dir, 'clip.mp4')
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc=duration=${seconds}:size=160x120:rate=10`,
        '-pix_fmt',
        'yuv420p',
        file,
      ])
      return readFileSync(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8

  it('returns a JPEG frame from a normal clip', async () => {
    expect(isJpeg(await extractFrame(makeVideo(4)))).toBe(true)
  })

  it('handles clips shorter than a second', async () => {
    expect(isJpeg(await extractFrame(makeVideo(0.5)))).toBe(true)
  })

  const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith('persona-frame-'))

  it('leaves no temporary files behind, on success or failure', async () => {
    const before = leftovers()
    await extractFrame(makeVideo(2))
    await extractFrame(Buffer.from('not a video')).catch(() => {})
    expect(leftovers()).toEqual(before)
  })

  it('rejects data that is not a video', async () => {
    await expect(extractFrame(Buffer.from('not a video'))).rejects.toThrow()
  })
})
