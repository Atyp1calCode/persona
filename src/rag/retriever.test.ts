import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRetriever } from './retriever.js'
import type { VectorStore, MemoryRecord } from './vectorStore.js'
import type { Embedder } from './embedder.js'
import {
  DEFAULT_RECENT_TURNS,
  DEFAULT_RECALL_LIMIT,
  DEFAULT_LORE_LIMIT,
  FACT_SOURCE_MAX_LENGTH,
} from '../constants.js'

const VECTOR = [0.1, 0.2, 0.3]

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'id',
    text: 'text',
    vector: VECTOR,
    type: 'lore',
    sessionId: '',
    metadata: '{}',
    ...overrides,
  }
}

function makeExchange(
  overrides: Partial<MemoryRecord> & { user?: string; assistant?: string } = {},
) {
  const { user = 'hello', assistant = 'hi', ...rest } = overrides
  return makeRecord({
    type: 'chat',
    sessionId: 's1',
    text: `User: ${user}\nAssistant: ${assistant}`,
    metadata: JSON.stringify({ timestamp: 1000, user, assistant }),
    ...rest,
  })
}

describe('createRetriever', () => {
  let store: VectorStore
  let embedder: Embedder

  beforeEach(() => {
    store = {
      insert: vi.fn().mockResolvedValue(['new-id']),
      search: vi.fn().mockResolvedValue([]),
      listByType: vi.fn().mockResolvedValue([]),
      getRecentBySession: vi.fn().mockResolvedValue([]),
      listLoreByScope: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      deleteBySession: vi.fn().mockResolvedValue(undefined),
    }
    embedder = {
      model: 'test-model',
      embed: vi.fn().mockResolvedValue(VECTOR),
      embedBatch: vi.fn().mockResolvedValue([VECTOR]),
    }
  })

  describe('retrieve()', () => {
    it('embeds the query before searching', async () => {
      await createRetriever(store, embedder).retrieve('what is X?', 's1')
      expect(embedder.embed).toHaveBeenCalledWith('what is X?')
    })

    it('searches lore and session history with their respective limits', async () => {
      await createRetriever(store, embedder).retrieve('query', 'session-1')

      expect(store.search).toHaveBeenCalledWith(
        VECTOR,
        DEFAULT_LORE_LIMIT,
        "type = 'lore' AND `sessionId` = ''",
      )
      // Over-fetches recall so the recent window can be removed without starving recall.
      expect(store.search).toHaveBeenCalledWith(
        VECTOR,
        DEFAULT_RECALL_LIMIT + DEFAULT_RECENT_TURNS,
        "type = 'chat' AND `sessionId` = 'session-1'",
      )
    })

    it('fetches the recent window for the session', async () => {
      await createRetriever(store, embedder).retrieve('query', 'session-1')
      expect(store.getRecentBySession).toHaveBeenCalledWith('session-1', DEFAULT_RECENT_TURNS)
    })

    it('returns lore, semantic recall, and recent turns separately', async () => {
      const lore = makeRecord({ type: 'lore', text: 'fact' })
      const older = makeExchange({ id: 'old', user: 'where do I live?', assistant: 'Berlin' })
      const recent = makeExchange({ id: 'r1', user: 'hi again', assistant: 'hello!' })
      vi.mocked(store.search).mockResolvedValueOnce([lore]).mockResolvedValueOnce([older])
      vi.mocked(store.getRecentBySession).mockResolvedValue([recent])

      const result = await createRetriever(store, embedder).retrieve('q', 's1')

      expect(result.lore).toEqual([lore])
      expect(result.recall).toEqual([older])
      expect(result.recent).toEqual([{ user: 'hi again', assistant: 'hello!' }])
    })

    it('excludes the recent window from semantic recall', async () => {
      const shared = makeExchange({ id: 'shared' })
      const olderOnly = makeExchange({ id: 'older' })
      vi.mocked(store.search).mockResolvedValueOnce([]).mockResolvedValueOnce([shared, olderOnly])
      vi.mocked(store.getRecentBySession).mockResolvedValue([shared])

      const result = await createRetriever(store, embedder).retrieve('q', 's1')

      expect(result.recall.map((r) => r.id)).toEqual(['older'])
    })

    it('drops recall whose distance exceeds the threshold but keeps all lore', async () => {
      const near = makeRecord({ id: 'near', type: 'lore', distance: 0.2 })
      const far = makeRecord({ id: 'far', type: 'lore', distance: 0.9 })
      const farRecall = makeExchange({ id: 'farRecall', distance: 0.95 })
      vi.mocked(store.search).mockResolvedValueOnce([near, far]).mockResolvedValueOnce([farRecall])

      const result = await createRetriever(store, embedder).retrieve('q', 's1')

      expect(result.lore.map((r) => r.id)).toEqual(['near', 'far'])
      expect(result.recall).toEqual([])
    })

    it('reconstructs recent turns from combined text when metadata lacks user/assistant', async () => {
      const legacy = makeRecord({
        id: 'legacy',
        type: 'chat',
        sessionId: 's1',
        text: 'User: my name is Dave\nAssistant: nice to meet you',
        metadata: JSON.stringify({ timestamp: 1000 }),
      })
      vi.mocked(store.getRecentBySession).mockResolvedValue([legacy])

      const result = await createRetriever(store, embedder).retrieve('q', 's1')

      expect(result.recent).toEqual([{ user: 'my name is Dave', assistant: 'nice to meet you' }])
    })

    it('respects custom retrieval limits', async () => {
      await createRetriever(store, embedder, {
        recentTurns: 2,
        recallLimit: 1,
        loreLimit: 4,
      }).retrieve('q', 's1')

      expect(store.search).toHaveBeenCalledWith(VECTOR, 4, "type = 'lore' AND `sessionId` = ''")
      expect(store.search).toHaveBeenCalledWith(VECTOR, 3, expect.stringContaining('chat'))
      expect(store.getRecentBySession).toHaveBeenCalledWith('s1', 2)
    })
  })

  describe('per-person facts', () => {
    const fact = (id: string, userId: string, userName: string, username?: string) =>
      makeRecord({
        id,
        text: `${userName} fact ${id}`,
        sessionId: '-100',
        metadata: JSON.stringify({ name: 'fact', userId, userName, username }),
      })
    const alexFact = fact('a1', '7', 'Alex', 'alexj')
    const samFact = fact('s1', '8', 'Sam', 'samw')

    // The store mock answers per-user searches from a fixed set, like the real LIKE prefilter.
    function stubPeople() {
      vi.mocked(store.listLoreByScope).mockResolvedValue([alexFact, samFact])
      vi.mocked(store.search).mockImplementation(async (_v, _l, filter) => {
        if (filter?.includes('"userId":"8"')) return [samFact]
        if (filter?.includes('"userId":"7"')) return [alexFact]
        return []
      })
    }

    it('includes the facts of every subject id, scoped to the group', async () => {
      stubPeople()
      const { lore } = await createRetriever(store, embedder).retrieve('hi', 's1', '-100', ['7'])
      expect(lore.map((r) => r.id)).toEqual(['a1'])
      expect(store.search).toHaveBeenCalledWith(
        VECTOR,
        DEFAULT_LORE_LIMIT,
        expect.stringContaining("`sessionId` = '-100'"),
      )
    })

    it('finds a mentioned member by name or @username without being told their id', async () => {
      stubPeople()
      const byName = await createRetriever(store, embedder).retrieve(
        'where does alex live?',
        's1',
        '-100',
      )
      expect(byName.lore.map((r) => r.id)).toEqual(['a1'])
      const byHandle = await createRetriever(store, embedder).retrieve(
        'ask @SamW about it',
        's1',
        '-100',
      )
      expect(byHandle.lore.map((r) => r.id)).toEqual(['s1'])
    })

    it('does not match a name inside a longer word', async () => {
      stubPeople()
      const { lore } = await createRetriever(store, embedder).retrieve(
        'the Samsung phone',
        's1',
        '-100',
      )
      expect(lore).toEqual([])
    })

    it('returns both people when two members share a first name', async () => {
      const otherAlex = fact('a2', '9', 'Alex', 'alexb')
      vi.mocked(store.listLoreByScope).mockResolvedValue([alexFact, otherAlex])
      vi.mocked(store.search).mockImplementation(async (_v, _l, filter) =>
        filter?.includes('"userId":"9"')
          ? [otherAlex]
          : filter?.includes('"userId":"7"')
            ? [alexFact]
            : [],
      )
      const { lore } = await createRetriever(store, embedder).retrieve(
        'what does Alex do?',
        's1',
        '-100',
      )
      expect(lore.map((r) => r.id).sort()).toEqual(['a1', 'a2'])
    })

    it('drops LIKE false positives and de-duplicates against group-wide results', async () => {
      vi.mocked(store.listLoreByScope).mockResolvedValue([alexFact])
      vi.mocked(store.search).mockImplementation(async (_v, _l, filter) =>
        filter?.includes('LIKE') ? [alexFact, samFact] : [alexFact],
      )
      const { lore } = await createRetriever(store, embedder).retrieve('hi', 's1', '-100', ['7'])
      expect(lore.map((r) => r.id)).toEqual(['a1'])
    })

    it('skips the member scan outside groups', async () => {
      await createRetriever(store, embedder).retrieve('hi', 's1')
      expect(store.listLoreByScope).not.toHaveBeenCalled()
    })

    it('stores the speaker with the fact and dedupes only against their own facts', async () => {
      const speaker = { id: '7', name: 'Alex', username: 'alexj' }
      await createRetriever(store, embedder).addFact('Alex lives in Camden', '-100', speaker)
      expect(store.search).toHaveBeenCalledWith(VECTOR, 1, expect.stringContaining('"userId":"7"'))
      expect(JSON.parse(vi.mocked(store.insert).mock.calls[0][0][0].metadata)).toEqual({
        name: 'fact',
        userId: '7',
        userName: 'Alex',
        username: 'alexj',
      })
    })

    it('keeps the originating message and bot reply on the fact, truncated', async () => {
      const long = 'x'.repeat(FACT_SOURCE_MAX_LENGTH + 50)
      await createRetriever(store, embedder).addFact('Alex is a nurse', '-100', undefined, {
        source: long,
        botReply: 'you are a nurse, right?',
      })
      const meta = JSON.parse(vi.mocked(store.insert).mock.calls[0][0][0].metadata)
      expect(meta.source).toHaveLength(FACT_SOURCE_MAX_LENGTH)
      expect(meta.botReply).toBe('you are a nurse, right?')
    })
  })

  describe('saveExchange()', () => {
    it('embeds the formatted exchange text', async () => {
      await createRetriever(store, embedder).saveExchange('hello', 'hi', 's1')
      expect(embedder.embed).toHaveBeenCalledWith('User: hello\nAssistant: hi')
    })

    it('inserts a chat record with user and assistant in metadata', async () => {
      await createRetriever(store, embedder).saveExchange('hello', 'hi', 'session-1')
      const [record] = vi.mocked(store.insert).mock.calls[0][0]
      expect(record).toMatchObject({
        text: 'User: hello\nAssistant: hi',
        type: 'chat',
        sessionId: 'session-1',
      })
      expect(JSON.parse(record.metadata)).toMatchObject({ user: 'hello', assistant: 'hi' })
    })
  })

  describe('addFact()', () => {
    it('stores a novel fact scoped to the chat', async () => {
      vi.mocked(store.insert).mockResolvedValue(['fact-id'])
      const id = await createRetriever(store, embedder).addFact('Alex lives in Camden', '-100')
      expect(id).toBe('fact-id')
      expect(store.search).toHaveBeenCalledWith(VECTOR, 1, "type = 'lore' AND `sessionId` = '-100'")
      expect(store.insert).toHaveBeenCalledWith([
        expect.objectContaining({ text: 'Alex lives in Camden', type: 'lore', sessionId: '-100' }),
      ])
    })

    it('skips a fact when a near-duplicate exists in the same scope', async () => {
      vi.mocked(store.search).mockResolvedValue([
        makeRecord({ text: 'Alex lives in Camden', distance: 0.05 }),
      ])
      const id = await createRetriever(store, embedder).addFact('Alex lives in Camden.', '-100')
      expect(id).toBeNull()
      expect(store.insert).not.toHaveBeenCalled()
    })

    it('stores a fact that is related but not a duplicate', async () => {
      vi.mocked(store.search).mockResolvedValue([
        makeRecord({ text: 'Alex lives in Camden', distance: 0.45 }),
      ])
      const id = await createRetriever(store, embedder).addFact('Alex works as a nurse', '-100')
      expect(id).toBe('new-id')
      expect(store.insert).toHaveBeenCalled()
    })
  })

  describe('updateLore()', () => {
    it('re-embeds the text, keeps scope and metadata, then removes the old entry', async () => {
      const old = makeRecord({
        id: 'old',
        text: 'Alex likes tea',
        sessionId: '-100',
        metadata: JSON.stringify({ name: 'fact', userId: '7', userName: 'Alex' }),
      })
      vi.mocked(store.listByType).mockResolvedValue([old])
      const id = await createRetriever(store, embedder).updateLore('old', 'Alex likes coffee')
      expect(id).toBe('new-id')
      expect(embedder.embed).toHaveBeenCalledWith('Alex likes coffee')
      expect(store.insert).toHaveBeenCalledWith([
        expect.objectContaining({
          text: 'Alex likes coffee',
          sessionId: '-100',
          metadata: old.metadata,
        }),
      ])
      expect(store.delete).toHaveBeenCalledWith('old')
    })

    it('returns null and changes nothing for an unknown id', async () => {
      expect(await createRetriever(store, embedder).updateLore('nope', 'x')).toBeNull()
      expect(store.insert).not.toHaveBeenCalled()
      expect(store.delete).not.toHaveBeenCalled()
    })
  })

  describe('addLore()', () => {
    it('embeds the lore content', async () => {
      await createRetriever(store, embedder).addLore('World', 'The world is flat.')
      expect(embedder.embed).toHaveBeenCalledWith('The world is flat.')
    })

    it('inserts a lore record with name in metadata', async () => {
      await createRetriever(store, embedder).addLore('World', 'The world is flat.')
      expect(store.insert).toHaveBeenCalledWith([
        expect.objectContaining({
          text: 'The world is flat.',
          type: 'lore',
          sessionId: '',
          metadata: JSON.stringify({ name: 'World' }),
        }),
      ])
    })

    it('returns the ID of the inserted record', async () => {
      vi.mocked(store.insert).mockResolvedValue(['lore-id'])
      const id = await createRetriever(store, embedder).addLore('X', 'content')
      expect(id).toBe('lore-id')
    })
  })
})
