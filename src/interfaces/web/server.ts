import express from 'express'
import cors from 'cors'
import path from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'
import type { Chatbot } from '../../core/chatbot.js'
import type { Retriever } from '../../rag/retriever.js'
import type { VectorStore } from '../../rag/vectorStore.js'
import { createLogger, type Logger } from '../../core/logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_DIST = path.resolve(__dirname, '../../../dist/client')

export function createWebServer(
  chatbot: Chatbot,
  retriever: Retriever,
  store: VectorStore,
  logger: Logger = createLogger(),
) {
  const app = express()
  app.use(cors())
  app.use(express.json())

  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(CLIENT_DIST))
  }

  app.post('/api/chat', async (req, res) => {
    const { message, sessionId = randomUUID() } = req.body as {
      message?: unknown
      sessionId?: string
    }

    if (typeof message !== 'string' || message.trim() === '') {
      res.status(400).json({ error: 'message is required and must be a non-empty string' })
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')

    const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`)

    try {
      for await (const chunk of chatbot.chat(message, sessionId)) {
        send({ chunk })
      }
      send({ done: true, sessionId })
    } catch (err) {
      logger.error('web: /api/chat stream failed', err)
      send({ error: String(err) })
    }

    res.end()
  })

  app.post('/api/lore', async (req, res) => {
    const { name, content } = req.body as { name: string; content: string }
    const id = await retriever.addLore(name, content)
    res.json({ id })
  })

  app.get('/api/lore', async (req, res) => {
    const records = await store.listByType('lore')
    // scope: '' = global (private-chat lore), a chat id = lore learned in that group.
    const { scope } = req.query as { scope?: string }
    const filtered = scope === undefined ? records : records.filter((r) => r.sessionId === scope)
    res.json(
      filtered.map((r) => ({
        id: r.id,
        text: r.text,
        scope: r.sessionId,
        ...JSON.parse(r.metadata),
      })),
    )
  })

  // Manually records a fact about one member of one group. The group id is required because
  // facts are scoped per group; name/username default to what is already known for that user.
  app.post('/api/facts', async (req, res) => {
    const { scope, userId, content, userName, username } = req.body as Record<string, unknown>
    const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
    if (!isText(scope) || !isText(userId) || !isText(content)) {
      res.status(400).json({ error: 'scope (group id), userId and content are required' })
      return
    }
    const id = userId.trim()
    let name = isText(userName) ? userName.trim() : undefined
    let handle = isText(username) ? username.trim().replace(/^@/, '') : undefined
    if (!name || handle === undefined) {
      const known = (await store.listLoreByScope(scope.trim()))
        .map(
          (r) =>
            JSON.parse(r.metadata) as { userId?: string; userName?: string; username?: string },
        )
        .find((m) => m.userId === id && m.userName)
      name ??= known?.userName
      handle ??= known?.username
    }
    if (!name) {
      res.status(400).json({
        error: 'userName is required: no facts are recorded yet for this user in this group',
      })
      return
    }
    const factId = await retriever.addFact(
      content.trim(),
      scope.trim(),
      { id, name, username: handle },
      { skipDedupe: true },
    )
    res.json({ id: factId })
  })

  // Edits the text of a lore entry or fact; scope and speaker are kept. The id changes.
  app.patch('/api/lore/:id', async (req, res) => {
    const { content } = req.body as { content?: unknown }
    if (typeof content !== 'string' || content.trim() === '') {
      res.status(400).json({ error: 'content is required' })
      return
    }
    const id = await retriever.updateLore(req.params.id, content.trim())
    if (!id) {
      res.status(404).json({ error: 'no such entry' })
      return
    }
    res.json({ id })
  })

  app.delete('/api/lore/:id', async (req, res) => {
    await store.delete(req.params.id)
    res.json({ ok: true })
  })

  app.get('/api/history', async (_req, res) => {
    const records = await store.listByType('chat')
    const sessions = new Map<
      string,
      { sessionId: string; exchanges: number; lastActivity: number }
    >()
    for (const r of records) {
      const { timestamp = 0 } = JSON.parse(r.metadata) as { timestamp?: number }
      const s = sessions.get(r.sessionId)
      if (!s) {
        sessions.set(r.sessionId, { sessionId: r.sessionId, exchanges: 1, lastActivity: timestamp })
      } else {
        s.exchanges++
        if (timestamp > s.lastActivity) s.lastActivity = timestamp
      }
    }
    res.json([...sessions.values()].sort((a, b) => b.lastActivity - a.lastActivity))
  })

  app.delete('/api/history/:sessionId', async (req, res) => {
    try {
      await store.deleteBySession(req.params.sessionId)
      res.json({ ok: true })
    } catch (err) {
      logger.error('web: failed to delete session', err)
      res.status(500).json({ ok: false, error: String(err) })
    }
  })

  if (process.env.NODE_ENV === 'production') {
    app.get('*', (_req, res) => {
      res.sendFile(path.join(CLIENT_DIST, 'index.html'))
    })
  }

  return app
}
