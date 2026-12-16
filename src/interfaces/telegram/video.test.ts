import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractFrame } from './video.js'
import { withUniqueBytes } from '../../adapters/piapi.js'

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

  it('still decodes as a normal image after a unique comment is added for PiAPI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-test-'))
    try {
      const frame = await extractFrame(makeVideo(2))
      const salted = withUniqueBytes(frame)
      expect(salted.length).toBeGreaterThan(frame.length)
      const file = join(dir, 'salted.jpg')
      writeFileSync(file, salted)
      // ffmpeg exits non-zero (and prints errors) if the JPEG is malformed.
      const result = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'])
      expect(result.stderr.toString()).toBe('')
      expect(result.status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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
