import { describe, it, expect, vi } from 'vitest'
import type { Chatbot } from '../../core/chatbot.js'
import type { VectorStore, MemoryRecord } from '../../rag/vectorStore.js'
import {
  TELEGRAM_THINKING_PLACEHOLDER,
  TELEGRAM_MESSAGE_MAX_LENGTH,
  TELEGRAM_EMPTY_RESPONSE,
  DEFAULT_THINKING_MESSAGES,
  THINKING_PREFIX,
  MEDIA_REACTION_NOTE,
} from '../../constants.js'

const mockBotInstance = vi.hoisted(() => ({
  on: vi.fn(),
  command: vi.fn(),
  callbackQuery: vi.fn(),
  catch: vi.fn(),
  start: vi.fn(),
}))

vi.mock('grammy', () => ({
  Bot: vi.fn(function () {
    return mockBotInstance
  }),
}))

import { createTelegramBot } from './bot.js'
import type { MediaDescriber } from './media.js'

function makeChatbot(chunks = ['Hi', ' there']): Chatbot {
  return {
    chat: vi.fn().mockImplementation(async function* () {
      for (const c of chunks) yield c
    }),
    observe: vi.fn().mockResolvedValue(undefined),
  }
}

function makeStore(overrides: Partial<VectorStore> = {}): VectorStore {
  return {
    insert: vi.fn().mockResolvedValue(['id']),
    search: vi.fn().mockResolvedValue([]),
    listByType: vi.fn().mockResolvedValue([]),
    getRecentBySession: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(undefined),
    deleteBySession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as VectorStore
}

function makeCtx(chatId: number, userId: number, text = 'Hello') {
  return {
    chat: { id: chatId },
    from: { id: userId },
    message: { text },
    reply: vi.fn().mockResolvedValue({ message_id: 42 }),
    api: { editMessageText: vi.fn().mockResolvedValue(undefined) },
  }
}

function makeGroupCtx(
  chatId: number,
  userId: number,
  text: string,
  overrides: {
    first_name?: string
    username?: string
    replyToBot?: boolean
    quoted?: { text: string; first_name?: string; username?: string }
  } = {},
) {
  const { first_name = 'Alex', username, replyToBot = false, quoted } = overrides
  const replyToMessage = replyToBot
    ? { from: { id: 999000 } }
    : quoted
      ? {
          from: { id: 8, first_name: quoted.first_name ?? 'Sam', username: quoted.username },
          text: quoted.text,
        }
      : undefined
  return {
    ...makeCtx(chatId, userId, text),
    chat: { id: chatId, type: 'supergroup' },
    from: { id: userId, first_name, username },
    me: { id: 999000, username: 'persona_bot' },
    message: {
      text,
      reply_to_message: replyToMessage,
    },
  }
}

function makeCommandCtx(chatId: number, match = '') {
  return {
    chat: { id: chatId },
    match,
    reply: vi.fn().mockResolvedValue(undefined),
  }
}

function getMessageHandler(chatbot: Chatbot, store?: VectorStore, allowedIds?: Set<number>) {
  vi.clearAllMocks()
  createTelegramBot('token', chatbot, store ?? makeStore(), allowedIds)
  return mockBotInstance.on.mock.calls[0][1] as (
    ctx: ReturnType<typeof makeCtx>,
    next?: () => Promise<void>,
  ) => Promise<void>
}

function getCommandHandler(name: string, store?: VectorStore) {
  vi.clearAllMocks()
  createTelegramBot('token', makeChatbot(), store ?? makeStore())
  const call = mockBotInstance.command.mock.calls.find((args) => args[0] === name)
  return call?.[1] as (ctx: ReturnType<typeof makeCommandCtx>) => Promise<void>
}

describe('createTelegramBot', () => {
  describe('allowlist', () => {
    it('responds to everyone when the allowlist is empty', async () => {
      const ctx = makeCtx(1, 2)
      await getMessageHandler(makeChatbot(), makeStore(), new Set())(ctx)
      expect(ctx.reply).toHaveBeenCalled()
    })

    it('responds to everyone when no allowlist is passed', async () => {
      const ctx = makeCtx(1, 2)
      await getMessageHandler(makeChatbot())(ctx)
      expect(ctx.reply).toHaveBeenCalled()
    })

    it('allows a message from an allowed user ID', async () => {
      const ctx = makeCtx(111, 456)
      await getMessageHandler(makeChatbot(), makeStore(), new Set([456]))(ctx)
      expect(ctx.reply).toHaveBeenCalled()
    })

    it('allows a message from an allowed chat ID', async () => {
      const ctx = makeCtx(-999, 456)
      await getMessageHandler(makeChatbot(), makeStore(), new Set([-999]))(ctx)
      expect(ctx.reply).toHaveBeenCalled()
    })

    it('silently ignores messages from users not in the allowlist', async () => {
      const chatbot = makeChatbot()
      const ctx = makeCtx(111, 222)
      await getMessageHandler(chatbot, makeStore(), new Set([999]))(ctx)
      expect(ctx.reply).not.toHaveBeenCalled()
      expect(chatbot.chat).not.toHaveBeenCalled()
    })
  })

  describe('message handling', () => {
    it('replies with the thinking placeholder while processing', async () => {
      const ctx = makeCtx(1, 2)
      await getMessageHandler(makeChatbot())(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(TELEGRAM_THINKING_PLACEHOLDER)
    })

    it('edits the placeholder with the full response when done', async () => {
      const ctx = makeCtx(123, 456, 'hi')
      await getMessageHandler(makeChatbot(['Hi', ' there']))(ctx)

      const lastCall = ctx.api.editMessageText.mock.calls.at(-1)
      expect(lastCall).toEqual([123, 42, 'Hi there'])
    })

    it('splits a response longer than the Telegram limit across messages', async () => {
      const long = 'a'.repeat(5000)
      const ctx = makeCtx(1, 2, 'hi')
      await getMessageHandler(makeChatbot([long]))(ctx)

      const lastEdit = ctx.api.editMessageText.mock.calls.at(-1)
      expect(lastEdit?.[2]).toHaveLength(TELEGRAM_MESSAGE_MAX_LENGTH)

      const overflow = ctx.reply.mock.calls.filter((c) => c[0] !== TELEGRAM_THINKING_PLACEHOLDER)
      expect(overflow).toHaveLength(1)
      expect(overflow[0][0]).toHaveLength(5000 - TELEGRAM_MESSAGE_MAX_LENGTH)
    })

    it('shows a fallback when the response is empty', async () => {
      const ctx = makeCtx(1, 2, 'hi')
      await getMessageHandler(makeChatbot([]))(ctx)

      const lastEdit = ctx.api.editMessageText.mock.calls.at(-1)
      expect(lastEdit?.[2]).toBe(TELEGRAM_EMPTY_RESPONSE)
    })

    it('does not pass command messages to the LLM', async () => {
      const chatbot = makeChatbot()
      const ctx = {
        ...makeCtx(1, 2, '/clear'),
        message: { text: '/clear', entities: [{ type: 'bot_command', offset: 0, length: 6 }] },
      }
      const next = vi.fn().mockResolvedValue(undefined)
      await getMessageHandler(chatbot)(ctx, next)
      expect(chatbot.chat).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalled()
    })

    it('uses the chat ID as the session ID by default', async () => {
      const chatbot = makeChatbot()
      const ctx = makeCtx(777, 456, 'hello')
      await getMessageHandler(chatbot)(ctx)
      expect(chatbot.chat).toHaveBeenCalledWith('hello', '777', {})
    })

    it('includes the quoted message as context when replying to a quote in a private chat', async () => {
      const chatbot = makeChatbot()
      const ctx = {
        ...makeCtx(777, 456, 'is that even true?'),
        message: {
          text: 'is that even true?',
          reply_to_message: { from: { first_name: 'Sam' }, text: 'the earth is flat' },
        },
      }
      await getMessageHandler(chatbot)(ctx)
      expect(chatbot.chat).toHaveBeenCalledWith(
        '[Quoting Sam: "the earth is flat"]\nis that even true?',
        '777',
        {},
      )
    })

    it('registers a message:text event listener', () => {
      vi.clearAllMocks()
      createTelegramBot('token', makeChatbot(), makeStore())
      expect(mockBotInstance.on).toHaveBeenCalledWith('message:text', expect.any(Function))
    })

    it('registers an error handler', () => {
      vi.clearAllMocks()
      createTelegramBot('token', makeChatbot(), makeStore())
      expect(mockBotInstance.catch).toHaveBeenCalled()
    })
  })

  describe('group chats', () => {
    function getGroupHandler(
      chatbot: Chatbot,
      userNotes?: Map<number, string[]>,
      groupLore?: Map<number, string[]>,
    ) {
      vi.clearAllMocks()
      createTelegramBot('token', chatbot, makeStore(), undefined, undefined, userNotes, groupLore)
      return mockBotInstance.on.mock.calls[0][1] as (ctx: unknown) => Promise<void>
    }

    describe('replying to photos and videos', () => {
      const photoRef = { file_id: 'p1', file_unique_id: 'u-p1' }

      function setup(describeMedia?: MediaDescriber) {
        const chatbot = makeChatbot()
        vi.clearAllMocks()
        createTelegramBot(
          'token',
          chatbot,
          makeStore(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          describeMedia,
        )
        const handler = mockBotInstance.on.mock.calls[0][1] as (ctx: unknown) => Promise<void>
        const ctx = (quotedMedia: object) => {
          const base = makeGroupCtx(-100, 7, '@persona_bot what is this?')
          return {
            ...base,
            message: {
              text: '@persona_bot what is this?',
              reply_to_message: {
                from: { id: 8, first_name: 'Sam', username: 'samw' },
                ...quotedMedia,
              },
            },
          }
        }
        return { chatbot, handler, ctx }
      }

      it('gives the model a description of the quoted photo', async () => {
        const describeMedia = vi.fn<MediaDescriber>().mockResolvedValue('A cat on a sofa.')
        const { chatbot, handler, ctx } = setup(describeMedia)
        await handler(ctx({ photo: [photoRef] }))

        expect(describeMedia).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ fileId: 'p1', kind: 'a photo' }),
        )
        expect(chatbot.chat).toHaveBeenCalledWith(
          '[Quoting Sam (@samw): a photo. What it shows: "A cat on a sofa."]\nAlex: what is this?',
          '-100',
          expect.objectContaining({
            mentionedUserIds: ['8'],
            extraInstructions: [MEDIA_REACTION_NOTE],
          }),
        )
      })

      it('says a video was described from a single frame', async () => {
        const describeMedia = vi.fn<MediaDescriber>().mockResolvedValue('Two people dancing.')
        const { chatbot, handler, ctx } = setup(describeMedia)
        await handler(ctx({ video: { file_id: 'v1', file_unique_id: 'u-v1' } }))
        expect(vi.mocked(chatbot.chat).mock.calls[0][0]).toContain(
          'a video (described from one frame). What it shows: "Two people dancing."',
        )
      })

      it('tells the model it could not view the media when describing fails', async () => {
        const { chatbot, handler, ctx } = setup(
          vi.fn<MediaDescriber>().mockResolvedValue(undefined),
        )
        await handler(ctx({ photo: [photoRef] }))
        expect(vi.mocked(chatbot.chat).mock.calls[0][0]).toBe(
          '[Quoting Sam (@samw): a photo that you could not view]\nAlex: what is this?',
        )
        // Nothing was described, so there is nothing to react to.
        expect(vi.mocked(chatbot.chat).mock.calls[0][2]).not.toHaveProperty('extraInstructions')
      })

      it('ignores media when no describer is configured', async () => {
        const { chatbot, handler, ctx } = setup(undefined)
        await handler(ctx({ photo: [photoRef] }))
        expect(vi.mocked(chatbot.chat).mock.calls[0][0]).toBe('Alex: what is this?')
      })

      it('does not describe media for messages that are not addressed to the bot', async () => {
        const describeMedia = vi.fn<MediaDescriber>()
        const { chatbot, handler, ctx } = setup(describeMedia)
        const c = ctx({ photo: [photoRef] })
        c.message.text = 'lol nice'
        await handler(c)
        expect(describeMedia).not.toHaveBeenCalled()
        expect(chatbot.chat).not.toHaveBeenCalled()
      })
    })

    it('observes un-addressed messages with attribution instead of replying', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, 'lunch anyone?', { username: 'alexj' })
      await getGroupHandler(chatbot)(ctx)

      expect(chatbot.observe).toHaveBeenCalledWith('Alex (@alexj): lunch anyone?', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: 'alexj' },
      })
      expect(chatbot.chat).not.toHaveBeenCalled()
      expect(ctx.reply).not.toHaveBeenCalled()
    })

    it('replies when mentioned, stripping the mention and attributing the speaker', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, '@persona_bot what time is it?')
      await getGroupHandler(chatbot)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith('Alex: what time is it?', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: undefined },
        mentionedUserIds: [],
        userNotes: undefined,
      })
      expect(chatbot.observe).not.toHaveBeenCalled()
    })

    it('replies when the message is a reply to the bot', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, 'yes please', { replyToBot: true })
      await getGroupHandler(chatbot)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith('Alex: yes please', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: undefined },
        mentionedUserIds: [],
        userNotes: undefined,
      })
    })

    it('includes the quoted message as context when replying to a tagged quote', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, '@persona_bot what do you think of this?', {
        quoted: {
          text: 'goths are just theater kids in mourning',
          first_name: 'Sam',
          username: 'samw',
        },
      })
      await getGroupHandler(chatbot)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith(
        '[Quoting Sam (@samw): "goths are just theater kids in mourning"]\n' +
          'Alex: what do you think of this?',
        '-100',
        {
          loreScope: '-100',
          speaker: { id: '7', name: 'Alex', username: undefined },
          mentionedUserIds: ['8'],
          userNotes: undefined,
        },
      )
    })

    it('does not add quote context when the reply target is the bot itself', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, 'yes please', { replyToBot: true })
      await getGroupHandler(chatbot)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith('Alex: yes please', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: undefined },
        mentionedUserIds: [],
        userNotes: undefined,
      })
    })

    it("passes the speaker's operator notes when configured", async () => {
      const chatbot = makeChatbot()
      const notes = new Map([[7, ['My neighbour', 'Prefers to be called Alex']]])
      const ctx = makeGroupCtx(-100, 7, '@persona_bot hi')
      await getGroupHandler(chatbot, notes)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith('Alex: hi', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: undefined },
        mentionedUserIds: [],
        userNotes: ['My neighbour', 'Prefers to be called Alex'],
      })
    })

    it('takes the thinking placeholder from the pool when one is provided', async () => {
      const chatbot = makeChatbot()
      const pool = { take: vi.fn().mockReturnValue('generated line…') }
      const lore = new Map([[-100, ['You are Annabel']]])
      vi.clearAllMocks()
      createTelegramBot(
        'token',
        chatbot,
        makeStore(),
        undefined,
        undefined,
        undefined,
        lore,
        undefined,
        pool,
      )
      const handler = mockBotInstance.on.mock.calls[0][1] as (ctx: unknown) => Promise<void>

      const ctx = makeGroupCtx(-100, 7, '@persona_bot hi')
      await handler(ctx)

      expect(pool.take).toHaveBeenCalledWith(-100, ['You are Annabel'])
      expect(ctx.reply.mock.calls[0][0]).toBe('💭 generated line…')
    })

    it('uses a random in-character thinking placeholder with the thinking prefix in groups', async () => {
      const chatbot = makeChatbot()
      const ctx = makeGroupCtx(-100, 7, '@persona_bot hi')
      await getGroupHandler(chatbot)(ctx)

      const placeholderText = ctx.reply.mock.calls[0][0] as string
      expect(placeholderText.startsWith(THINKING_PREFIX)).toBe(true)
      expect(DEFAULT_THINKING_MESSAGES).toContain(placeholderText.slice(THINKING_PREFIX.length))
    })

    it('keeps the placeholder until the full reply, then edits once', async () => {
      const chatbot = makeChatbot(['chunk1 ', 'chunk2 ', 'chunk3'])
      const ctx = makeGroupCtx(-100, 7, '@persona_bot hi')
      await getGroupHandler(chatbot)(ctx)

      expect(ctx.api.editMessageText).toHaveBeenCalledTimes(1)
      expect(ctx.api.editMessageText).toHaveBeenCalledWith(-100, 42, 'chunk1 chunk2 chunk3')
    })

    it("passes the group's persona lore when configured", async () => {
      const chatbot = makeChatbot()
      const lore = new Map([[-100, ['You are Annabel']]])
      const ctx = makeGroupCtx(-100, 7, '@persona_bot hi')
      await getGroupHandler(chatbot, undefined, lore)(ctx)

      expect(chatbot.chat).toHaveBeenCalledWith('Alex: hi', '-100', {
        loreScope: '-100',
        speaker: { id: '7', name: 'Alex', username: undefined },
        mentionedUserIds: [],
        userNotes: undefined,
        personaLore: ['You are Annabel'],
      })
    })

    it('does not observe or attribute in private chats', async () => {
      const chatbot = makeChatbot()
      const ctx = makeCtx(777, 456, 'hello')
      await getMessageHandler(chatbot)(ctx)
      expect(chatbot.chat).toHaveBeenCalledWith('hello', '777', {})
      expect(chatbot.observe).not.toHaveBeenCalled()
    })
  })

  describe('/new command', () => {
    it('switches to a named session', async () => {
      const chatbot = makeChatbot()
      vi.clearAllMocks()
      createTelegramBot('token', chatbot, makeStore())
      const newHandler = mockBotInstance.command.mock.calls.find((args) => args[0] === 'new')?.[1]
      const msgHandler = mockBotInstance.on.mock.calls[0][1]

      const cmdCtx = makeCommandCtx(100, 'work')
      await newHandler(cmdCtx)
      expect(cmdCtx.reply).toHaveBeenCalledWith(expect.stringContaining('"work"'))

      const msgCtx = makeCtx(100, 1, 'hi')
      await msgHandler(msgCtx)
      expect(chatbot.chat).toHaveBeenCalledWith('hi', '100:work', {})
    })

    it('auto-generates a session name when none is provided', async () => {
      const handler = getCommandHandler('new')
      const ctx = makeCommandCtx(1, '')
      await handler(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/Started new conversation/))
    })

    it('registers the /new command', () => {
      vi.clearAllMocks()
      createTelegramBot('token', makeChatbot(), makeStore())
      expect(mockBotInstance.command).toHaveBeenCalledWith('new', expect.any(Function))
    })
  })

  describe('/clear command', () => {
    it('deletes the current session from the store', async () => {
      const store = makeStore()
      const handler = getCommandHandler('clear', store)
      const ctx = makeCommandCtx(42)
      await handler(ctx)
      expect(store.deleteBySession).toHaveBeenCalledWith('42')
    })

    it('replies confirming the conversation was cleared', async () => {
      const handler = getCommandHandler('clear')
      const ctx = makeCommandCtx(1)
      await handler(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('cleared'))
    })

    it('resets to the default session after clearing', async () => {
      const chatbot = makeChatbot()
      vi.clearAllMocks()
      createTelegramBot('token', chatbot, makeStore())
      const newHandler = mockBotInstance.command.mock.calls.find((args) => args[0] === 'new')?.[1]
      const clearHandler = mockBotInstance.command.mock.calls.find(
        (args) => args[0] === 'clear',
      )?.[1]
      const msgHandler = mockBotInstance.on.mock.calls[0][1]

      await newHandler(makeCommandCtx(5, 'myconv'))
      await clearHandler(makeCommandCtx(5))

      const msgCtx = makeCtx(5, 1, 'hello')
      await msgHandler(msgCtx)
      expect(chatbot.chat).toHaveBeenCalledWith('hello', '5', {})
    })
  })

  describe('/facts command (admin only)', () => {
    const lore = (sessionId: string, text: string, userId = '7'): MemoryRecord => ({
      id: text,
      text,
      vector: [],
      type: 'lore',
      sessionId,
      metadata: JSON.stringify({ userId, userName: 'Alex', username: 'alexj' }),
    })
    const store = () =>
      makeStore({
        listByType: vi
          .fn()
          .mockResolvedValue([lore('-100', 'likes tea'), lore('-200', 'is a nurse')]),
      })

    function setup(adminIds: Set<number>) {
      vi.clearAllMocks()
      createTelegramBot(
        'token',
        makeChatbot(),
        store(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        adminIds,
      )
      const command = mockBotInstance.command.mock.calls.find((a) => a[0] === 'facts')![1]
      const callback = mockBotInstance.callbackQuery.mock.calls[0][1]
      return { command, callback }
    }
    const privateCtx = (userId: number, match = '') => ({
      ...makeCommandCtx(userId, match),
      chat: { id: userId, type: 'private' },
      from: { id: userId },
      api: { getChat: vi.fn().mockResolvedValue({ title: 'Cool Group' }) },
    })

    it('offers the groups with fact counts as buttons', async () => {
      const { command } = setup(new Set([1]))
      const ctx = privateCtx(1)
      await command(ctx)
      expect(ctx.reply).toHaveBeenCalledWith('Which group?', {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Cool Group (1)', callback_data: 'facts:-100' }],
            [{ text: 'Cool Group (1)', callback_data: 'facts:-200' }],
          ],
        },
      })
    })

    it('shows the facts of the group picked from the buttons', async () => {
      const { callback } = setup(new Set([1]))
      const ctx = {
        ...privateCtx(1),
        match: ['facts:-100', '-100'],
        answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
      }
      await callback(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Alex (@alexj) [7]\n• likes tea'),
      )
      expect(ctx.reply).toHaveBeenCalledWith(expect.not.stringContaining('is a nurse'))
    })

    it('accepts a group id as an argument and rejects junk', async () => {
      const { command } = setup(new Set([1]))
      const ok = privateCtx(1, '-200')
      await command(ok)
      expect(ok.reply).toHaveBeenCalledWith(expect.stringContaining('• is a nurse'))
      const bad = privateCtx(1, 'drop table')
      await command(bad)
      expect(bad.reply).toHaveBeenCalledWith(expect.stringContaining('Usage'))
    })

    it('ignores non-admins, groups, and everyone when no admins are configured', async () => {
      const { command, callback } = setup(new Set([1]))
      const stranger = privateCtx(2)
      await command(stranger)
      const inGroup = { ...privateCtx(1), chat: { id: -100, type: 'supergroup' } }
      await command(inGroup)
      const strangerTap = {
        ...privateCtx(2),
        match: ['facts:-100', '-100'],
        answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
      }
      await callback(strangerTap)
      const none = setup(new Set())
      const nobody = privateCtx(1)
      await none.command(nobody)
      for (const ctx of [stranger, inGroup, strangerTap, nobody]) {
        expect(ctx.reply).not.toHaveBeenCalled()
      }
    })
  })

  describe('/sessions command', () => {
    it('reports no conversations when history is empty', async () => {
      const handler = getCommandHandler('sessions')
      const ctx = makeCommandCtx(1)
      await handler(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('No conversations'))
    })

    it('lists only sessions belonging to the current chat', async () => {
      const record = (sessionId: string): MemoryRecord => ({
        id: '1',
        text: '',
        vector: [],
        type: 'chat',
        sessionId,
        metadata: '{}',
      })
      const store = makeStore({
        listByType: vi.fn().mockResolvedValue([record('10'), record('10:work'), record('99')]),
      })
      const handler = getCommandHandler('sessions', store)
      const ctx = makeCommandCtx(10)
      await handler(ctx)
      const reply: string = ctx.reply.mock.calls[0][0]
      expect(reply).toContain('default')
      expect(reply).toContain('work')
      expect(reply).not.toContain('99')
    })

    it('marks the active session with a checkmark', async () => {
      const store = makeStore({
        listByType: vi
          .fn()
          .mockResolvedValue([
            { id: '1', text: '', vector: [], type: 'chat', sessionId: '7', metadata: '{}' },
          ]),
      })
      const handler = getCommandHandler('sessions', store)
      const ctx = makeCommandCtx(7)
      await handler(ctx)
      expect(ctx.reply.mock.calls[0][0]).toContain('✓')
    })
  })

  describe('/switch command', () => {
    it('replies with usage when no name is given', async () => {
      const handler = getCommandHandler('switch')
      const ctx = makeCommandCtx(1, '')
      await handler(ctx)
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Usage'))
    })

    it('switches to the named session', async () => {
      const chatbot = makeChatbot()
      vi.clearAllMocks()
      createTelegramBot('token', chatbot, makeStore())
      const switchHandler = mockBotInstance.command.mock.calls.find(
        (args) => args[0] === 'switch',
      )?.[1]
      const msgHandler = mockBotInstance.on.mock.calls[0][1]

      await switchHandler(makeCommandCtx(3, 'project'))
      const msgCtx = makeCtx(3, 1, 'hi')
      await msgHandler(msgCtx)
      expect(chatbot.chat).toHaveBeenCalledWith('hi', '3:project', {})
    })

    it('switches back to the default session when given "default"', async () => {
      const chatbot = makeChatbot()
      vi.clearAllMocks()
      createTelegramBot('token', chatbot, makeStore())
      const newHandler = mockBotInstance.command.mock.calls.find((args) => args[0] === 'new')?.[1]
      const switchHandler = mockBotInstance.command.mock.calls.find(
        (args) => args[0] === 'switch',
      )?.[1]
      const msgHandler = mockBotInstance.on.mock.calls[0][1]

      await newHandler(makeCommandCtx(8, 'temp'))
      await switchHandler(makeCommandCtx(8, 'default'))

      const msgCtx = makeCtx(8, 1, 'hello')
      await msgHandler(msgCtx)
      expect(chatbot.chat).toHaveBeenCalledWith('hello', '8', {})
    })
  })
})
