import type { Embedder } from './embedder.js'
import type { MemoryRecord, VectorStore } from './vectorStore.js'
import { chatSessionFilter, loreScopeFilter, userFactsFilter } from './filters.js'
import {
  DEFAULT_RECENT_TURNS,
  DEFAULT_RECALL_LIMIT,
  DEFAULT_LORE_LIMIT,
  DEFAULT_RELEVANCE_MAX_DISTANCE,
  FACT_DEDUPE_MAX_DISTANCE,
  FACT_SOURCE_MAX_LENGTH,
} from '../constants.js'

export interface Turn {
  user: string
  assistant: string
}

/** The group member a fact was learned from; ids are opaque strings (Telegram user ids). */
export interface Speaker {
  id: string
  name: string
  username?: string
}

interface FactMetadata {
  userId?: string
  userName?: string
  username?: string
}

function parseFactMetadata(record: MemoryRecord): FactMetadata {
  try {
    return JSON.parse(record.metadata) as FactMetadata
  } catch {
    return {}
  }
}

function formatPerson(name: string, username?: string): string {
  return username ? `${name} (@${username})` : name
}

/** Renders a lore record for the prompt, labelled with the person it is about when known. */
export function describeLore(record: MemoryRecord): string {
  const { userName, username } = parseFactMetadata(record)
  return userName ? `[about ${formatPerson(userName, username)}] ${record.text}` : record.text
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Ids of known group members whose name or @username appears in the query. */
function findMentionedUserIds(query: string, scopeLore: MemoryRecord[]): string[] {
  const members = new Map<string, FactMetadata>()
  for (const record of scopeLore) {
    const meta = parseFactMetadata(record)
    if (meta.userId) members.set(meta.userId, meta)
  }
  const mentions = (term: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'iu').test(query)
  return [...members]
    .filter(
      ([, m]) => (m.userName && mentions(m.userName)) || (m.username && mentions(`@${m.username}`)),
    )
    .map(([id]) => id)
}

export interface RetrievedContext {
  /** Background facts relevant to the current message. */
  lore: MemoryRecord[]
  /** Older exchanges semantically similar to the current message (excludes the recent window). */
  recall: MemoryRecord[]
  /** The most recent exchanges, oldest-first, to be replayed as real conversation turns. */
  recent: Turn[]
}

export interface RetrieverOptions {
  recentTurns?: number
  recallLimit?: number
  loreLimit?: number
  maxDistance?: number
}

export interface FactOptions {
  /** Skip the near-duplicate check (for facts added on purpose). */
  skipDedupe?: boolean
  /** The message the fact was learned from, kept on the fact for traceability. */
  source?: string
  /** The bot's reply to that message, when the fact was extracted from an exchange. */
  botReply?: string
}

export interface Retriever {
  /**
   * `loreScope` limits lore to global entries plus those scoped to that chat ('' = global only).
   * `subjectIds` are group members whose facts must be included (the speaker, anyone quoted);
   * members whose name or @username appears in the query are added automatically.
   */
  retrieve(
    query: string,
    sessionId: string,
    loreScope?: string,
    subjectIds?: string[],
  ): Promise<RetrievedContext>
  saveExchange(userMsg: string, assistantMsg: string, sessionId: string): Promise<void>
  addLore(name: string, content: string, scope?: string): Promise<string>
  /**
   * Rewrites a lore/fact entry's text, keeping its scope and speaker metadata. The entry is
   * re-embedded, so it gets a new id; null = no such entry.
   */
  updateLore(id: string, content: string): Promise<string | null>
  /**
   * Stores an extracted fact unless a near-duplicate already exists (for the same speaker, when
   * given, otherwise anywhere in the scope); null = skipped.
   */
  addFact(
    content: string,
    scope: string,
    speaker?: Speaker,
    options?: FactOptions,
  ): Promise<string | null>
}

function parseExchange(record: MemoryRecord): Turn {
  const meta = JSON.parse(record.metadata) as { user?: string; assistant?: string }
  if (typeof meta.user === 'string' && typeof meta.assistant === 'string') {
    return { user: meta.user, assistant: meta.assistant }
  }
  // Fallback for exchanges saved before user/assistant were stored in metadata.
  const match = /^User: ([\s\S]*?)\nAssistant: ([\s\S]*)$/.exec(record.text)
  return match ? { user: match[1], assistant: match[2] } : { user: '', assistant: record.text }
}

export function createRetriever(
  store: VectorStore,
  embedder: Embedder,
  options: RetrieverOptions = {},
): Retriever {
  const {
    recentTurns = DEFAULT_RECENT_TURNS,
    recallLimit = DEFAULT_RECALL_LIMIT,
    loreLimit = DEFAULT_LORE_LIMIT,
    maxDistance = DEFAULT_RELEVANCE_MAX_DISTANCE,
  } = options

  const isRelevant = (r: MemoryRecord) => r.distance === undefined || r.distance <= maxDistance

  return {
    async retrieve(query, sessionId, loreScope = '', subjectIds = []) {
      const vector = await embedder.embed(query)
      const [groupLore, semantic, recentRecords, scopeLore] = await Promise.all([
        store.search(vector, loreLimit, loreScopeFilter(loreScope)),
        // Over-fetch so that, after removing the recent window, recallLimit older matches remain.
        store.search(vector, recallLimit + recentTurns, chatSessionFilter(sessionId)),
        store.getRecentBySession(sessionId, recentTurns),
        // Per-person facts only exist in groups; skip the member scan for global/private scope.
        loreScope ? store.listLoreByScope(loreScope) : Promise.resolve([]),
      ])

      // Everyone this message concerns gets their own facts fetched, so a question about
      // someone is answered from that person's record rather than hoping it ranks in the
      // group-wide top results.
      const subjects = [...new Set([...subjectIds, ...findMentionedUserIds(query, scopeLore)])]
      const personFacts = await Promise.all(
        subjects.map(async (userId) =>
          (await store.search(vector, loreLimit, userFactsFilter(loreScope, userId))).filter(
            (r) => parseFactMetadata(r).userId === userId,
          ),
        ),
      )
      const seen = new Set<string>()
      const lore = [...personFacts.flat(), ...groupLore].filter((r) => {
        if (seen.has(r.id)) return false
        seen.add(r.id)
        return true
      })

      const recentIds = new Set(recentRecords.map((r) => r.id))
      const recall = semantic
        .filter((r) => !recentIds.has(r.id))
        .filter(isRelevant)
        .slice(0, recallLimit)

      return {
        // Lore is deliberately not distance-filtered: personal facts are few (capped by
        // loreLimit) and dropping one on a borderline distance loses memory the user expects
        // the bot to have. The system prompt already tells the model to ignore irrelevant
        // background, so including a stray fact is cheap while missing one is not.
        lore,
        recall,
        recent: recentRecords.map(parseExchange),
      }
    },

    async saveExchange(userMsg, assistantMsg, sessionId) {
      const text = `User: ${userMsg}\nAssistant: ${assistantMsg}`
      const vector = await embedder.embed(text)
      await store.insert([
        {
          text,
          vector,
          type: 'chat',
          sessionId,
          // user/assistant are stored separately so recent turns can be replayed as real messages.
          metadata: JSON.stringify({
            timestamp: Date.now(),
            user: userMsg,
            assistant: assistantMsg,
          }),
        },
      ])
    },

    async addFact(content, scope, speaker, { skipDedupe = false, source, botReply } = {}) {
      const vector = await embedder.embed(content)
      if (!skipDedupe) {
        const dedupeFilter = speaker ? userFactsFilter(scope, speaker.id) : loreScopeFilter(scope)
        const [nearest] = await store.search(vector, 1, dedupeFilter)
        if (nearest?.distance !== undefined && nearest.distance <= FACT_DEDUPE_MAX_DISTANCE) {
          return null
        }
      }
      const [id] = await store.insert([
        {
          text: content,
          vector,
          type: 'lore',
          sessionId: scope,
          metadata: JSON.stringify({
            name: 'fact',
            ...(speaker && {
              userId: speaker.id,
              userName: speaker.name,
              username: speaker.username,
            }),
            source: source?.slice(0, FACT_SOURCE_MAX_LENGTH),
            botReply: botReply?.slice(0, FACT_SOURCE_MAX_LENGTH),
          }),
        },
      ])
      return id
    },

    async updateLore(id, content) {
      const existing = (await store.listByType('lore')).find((r) => r.id === id)
      if (!existing) return null
      const vector = await embedder.embed(content)
      // Insert before deleting so a failed embed or insert never loses the original.
      const [newId] = await store.insert([
        {
          text: content,
          vector,
          type: 'lore',
          sessionId: existing.sessionId,
          metadata: existing.metadata,
        },
      ])
      await store.delete(id)
      return newId
    },

    async addLore(name, content, scope = '') {
      const vector = await embedder.embed(content)
      const [id] = await store.insert([
        {
          text: content,
          vector,
          type: 'lore',
          sessionId: scope,
          metadata: JSON.stringify({ name }),
        },
      ])
      return id
    },
  }
}
