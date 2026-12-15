import { describe, it, expect } from 'vitest'
import { formatFacts, listFactScopes } from './factsView.js'
import type { MemoryRecord } from '../../rag/vectorStore.js'

const rec = (sessionId: string, text: string, metadata: object = {}): MemoryRecord => ({
  id: text,
  text,
  vector: [],
  type: 'lore',
  sessionId,
  metadata: JSON.stringify(metadata),
})

describe('listFactScopes', () => {
  it('counts per group, ignores global lore, and puts the biggest first', () => {
    const lore = [rec('', 'global'), rec('-1', 'a'), rec('-2', 'b'), rec('-2', 'c')]
    expect(listFactScopes(lore)).toEqual([
      { scope: '-2', count: 2 },
      { scope: '-1', count: 1 },
    ])
  })
})

describe('formatFacts', () => {
  const alex = { userId: '7', userName: 'Alex', username: 'alexj' }

  it('groups facts by person and lists untied facts last', () => {
    const lore = [
      rec('-1', 'likes tea', alex),
      rec('-1', 'is a nurse', { userId: '8', userName: 'Sam' }),
      rec('-1', 'lives in Berlin', alex),
      rec('-1', 'group is called X'),
      rec('-2', 'other group fact', alex),
    ]
    expect(formatFacts(lore, '-1', 'My Group')).toBe(
      [
        'Facts for My Group (4)',
        '',
        'Alex (@alexj) [7]\n• likes tea\n• lives in Berlin',
        '',
        'Sam [8]\n• is a nurse',
        '',
        'Not tied to a user\n• group is called X',
      ].join('\n'),
    )
  })

  it('says so when a group has no facts', () => {
    expect(formatFacts([rec('-2', 'x')], '-1')).toBe('No facts recorded for -1.')
  })
})
