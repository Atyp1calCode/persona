import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import { createWebServer } from './server.js'
import type { Chatbot } from '../../core/chatbot.js'
import type { Retriever } from '../../rag/retriever.js'
import type { VectorStore } from '../../rag/vectorStore.js'

function makeStore(overrides: Partial<VectorStore> = {}): VectorStore {
  return {
    insert: vi.fn().mockResolvedValue(['id']),
    search: vi.fn().mockResolvedValue([]),
    listByType: vi.fn().mockResolvedValue([]),
    getRecentBySession: vi.fn().mockResolvedValue([]),
    listLoreByScope: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(undefined),
    deleteBySession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as VectorStore
}

function makeRetriever(overrides: Partial<Retriever> = {}): Retriever {
  return {
    retrieve: vi.fn().mockResolvedValue({ lore: [], history: [] }),
    saveExchange: vi.fn().mockResolvedValue(undefined),
    addLore: vi.fn().mockResolvedValue('new-lore-id'),
    addFact: vi.fn().mockResolvedValue('new-fact-id'),
    updateLore: vi.fn().mockResolvedValue('updated-id'),
    ...overrides,
  }
}

function makeChatbot(chunks = ['Hello']): Chatbot {
  return {
    chat: vi.fn().mockImplementation(async function* () {
      for (const c of chunks) yield c
    }),
    observe: vi.fn().mockResolvedValue(undefined),
  }
}

async function collectSSE(res: request.Response): Promise<string> {
  // supertest buffers the full response body in res.text for text/* content types
  return res.text
}

describe('createWebServer', () => {
  describe('GET /api/lore', () => {
    it('returns an empty array when there is no lore', async () => {
      const app = createWebServer(makeChatbot(), makeRetriever(), makeStore())
      const res = await request(app).get('/api/lore')
      expect(res.status).toBe(200)
      expect(res.body).toEqual([])
    })

    it('returns lore records with metadata merged in', async () => {
      const store = makeStore({
        listByType: vi.fn().mockResolvedValue([
          {
            id: 'l1',
            text: 'some lore',
            vector: [],
            type: 'lore',
            sessionId: '',
            metadata: JSON.stringify({ name: 'World' }),
          },
        ]),
      })
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), store)).get(
        '/api/lore',
      )
      expect(res.status).toBe(200)
      expect(res.body).toEqual([{ id: 'l1', text: 'some lore', scope: '', name: 'World' }])
    })

    it('filters by scope when the query param is given', async () => {
      const record = (id: string, sessionId: string) => ({
        id,
        text: `lore ${id}`,
        vector: [],
        type: 'lore' as const,
        sessionId,
        metadata: '{"name":"fact"}',
      })
      const store = makeStore({
        listByType: vi
          .fn()
          .mockResolvedValue([record('a', ''), record('b', '-100'), record('c', '-200')]),
      })
      const app = createWebServer(makeChatbot(), makeRetriever(), store)

      const groupRes = await request(app).get('/api/lore?scope=-100')
      expect(groupRes.body.map((r: { id: string }) => r.id)).toEqual(['b'])

      const globalRes = await request(app).get('/api/lore?scope=')
      expect(globalRes.body.map((r: { id: string }) => r.id)).toEqual(['a'])
    })
  })

  describe('POST /api/lore', () => {
    it('adds lore via the retriever and returns the new id', async () => {
      const retriever = makeRetriever()
      const res = await request(createWebServer(makeChatbot(), retriever, makeStore()))
        .post('/api/lore')
        .send({ name: 'World', content: 'The world is round.' })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ id: 'new-lore-id' })
      expect(retriever.addLore).toHaveBeenCalledWith('World', 'The world is round.')
    })
  })

  describe('POST /api/facts', () => {
    const body = { scope: '-100', userId: '7', content: 'Alex is allergic to peanuts' }

    it('stores the fact against the user in that group, skipping dedupe', async () => {
      const retriever = makeRetriever()
      const app = createWebServer(makeChatbot(), retriever, makeStore())
      const res = await request(app)
        .post('/api/facts')
        .send({ ...body, userName: 'Alex', username: '@alexj' })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ id: 'new-fact-id' })
      expect(retriever.addFact).toHaveBeenCalledWith(
        'Alex is allergic to peanuts',
        '-100',
        { id: '7', name: 'Alex', username: 'alexj' },
        { skipDedupe: true },
      )
    })

    it('fills in name and username from facts already recorded for that user', async () => {
      const retriever = makeRetriever()
      const store = makeStore({
        listLoreByScope: vi.fn().mockResolvedValue([
          {
            id: 'f1',
            text: 'x',
            vector: [],
            type: 'lore',
            sessionId: '-100',
            metadata: JSON.stringify({ userId: '7', userName: 'Alex', username: 'alexj' }),
          },
        ]),
      })
      const res = await request(createWebServer(makeChatbot(), retriever, store))
        .post('/api/facts')
        .send(body)
      expect(res.status).toBe(200)
      expect(retriever.addFact).toHaveBeenCalledWith(
        'Alex is allergic to peanuts',
        '-100',
        { id: '7', name: 'Alex', username: 'alexj' },
        { skipDedupe: true },
      )
    })

    it('rejects a request without the group id', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/facts')
        .send({ userId: '7', content: 'x' })
      expect(res.status).toBe(400)
    })

    it('asks for userName when the user is unknown in that group', async () => {
      const retriever = makeRetriever()
      const res = await request(createWebServer(makeChatbot(), retriever, makeStore()))
        .post('/api/facts')
        .send(body)
      expect(res.status).toBe(400)
      expect(retriever.addFact).not.toHaveBeenCalled()
    })
  })

  describe('PATCH /api/lore/:id', () => {
    it('updates the text and returns the new id', async () => {
      const retriever = makeRetriever()
      const res = await request(createWebServer(makeChatbot(), retriever, makeStore()))
        .patch('/api/lore/abc')
        .send({ content: '  Alex is vegan ' })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ id: 'updated-id' })
      expect(retriever.updateLore).toHaveBeenCalledWith('abc', 'Alex is vegan')
    })

    it('returns 404 for an unknown id and 400 for empty content', async () => {
      const retriever = makeRetriever({ updateLore: vi.fn().mockResolvedValue(null) })
      const app = createWebServer(makeChatbot(), retriever, makeStore())
      expect((await request(app).patch('/api/lore/nope').send({ content: 'x' })).status).toBe(404)
      expect((await request(app).patch('/api/lore/nope').send({ content: ' ' })).status).toBe(400)
    })
  })

  describe('DELETE /api/lore/:id', () => {
    it('deletes the record and returns ok', async () => {
      const store = makeStore()
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), store)).delete(
        '/api/lore/abc-123',
      )

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ ok: true })
      expect(store.delete).toHaveBeenCalledWith('abc-123')
    })
  })

  describe('GET /api/history', () => {
    it('returns an empty array when there are no chat records', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore())).get(
        '/api/history',
      )
      expect(res.status).toBe(200)
      expect(res.body).toEqual([])
    })

    it('groups records by sessionId and counts exchanges', async () => {
      const store = makeStore({
        listByType: vi.fn().mockResolvedValue([
          {
            id: '1',
            text: 'a',
            vector: [],
            type: 'chat',
            sessionId: 's1',
            metadata: JSON.stringify({ timestamp: 1000 }),
          },
          {
            id: '2',
            text: 'b',
            vector: [],
            type: 'chat',
            sessionId: 's1',
            metadata: JSON.stringify({ timestamp: 2000 }),
          },
          {
            id: '3',
            text: 'c',
            vector: [],
            type: 'chat',
            sessionId: 's2',
            metadata: JSON.stringify({ timestamp: 500 }),
          },
        ]),
      })
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), store)).get(
        '/api/history',
      )
      expect(res.status).toBe(200)
      expect(res.body).toEqual([
        { sessionId: 's1', exchanges: 2, lastActivity: 2000 },
        { sessionId: 's2', exchanges: 1, lastActivity: 500 },
      ])
    })
  })

  describe('DELETE /api/history/:sessionId', () => {
    it('deletes all records for the session and returns ok', async () => {
      const store = makeStore()
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), store)).delete(
        '/api/history/my-session',
      )
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ ok: true })
      expect(store.deleteBySession).toHaveBeenCalledWith('my-session')
    })
  })

  describe('POST /api/chat', () => {
    it('responds with SSE content-type', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ message: 'hello', sessionId: 'test' })

      expect(res.headers['content-type']).toMatch(/text\/event-stream/)
    })

    it('streams chunk events followed by a done event', async () => {
      const app = createWebServer(makeChatbot(['Hi', ' there']), makeRetriever(), makeStore())
      const res = await request(app).post('/api/chat').send({ message: 'hello', sessionId: 'test' })

      const body = await collectSSE(res)
      expect(body).toContain('data: {"chunk":"Hi"}')
      expect(body).toContain('data: {"chunk":" there"}')
      expect(body).toContain('"done":true')
    })

    it('includes the sessionId in the done event', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ message: 'hello', sessionId: 'my-session' })

      expect(await collectSSE(res)).toContain('"sessionId":"my-session"')
    })

    it('generates a sessionId when none is provided', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ message: 'hello' })

      expect(await collectSSE(res)).toMatch(/"sessionId":"[0-9a-f-]+"/)
    })

    it('returns 400 when message is missing', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ sessionId: 's1' })

      expect(res.status).toBe(400)
    })

    it('returns 400 when message is empty', async () => {
      const res = await request(createWebServer(makeChatbot(), makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ message: '   ', sessionId: 's1' })

      expect(res.status).toBe(400)
    })

    it('sends an error event when the chatbot throws', async () => {
      const chatbot: Chatbot = {
        chat: vi.fn().mockImplementation(async function* () {
          throw new Error('LLM failed')
        }),
        observe: vi.fn().mockResolvedValue(undefined),
      }

      const res = await request(createWebServer(chatbot, makeRetriever(), makeStore()))
        .post('/api/chat')
        .send({ message: 'hello', sessionId: 's1' })

      expect(await collectSSE(res)).toContain('"error"')
    })
  })
})
