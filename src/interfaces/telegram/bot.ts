import { Bot, type Context } from 'grammy'
import type { Chatbot } from '../../core/chatbot.js'
import type { ThinkingPool } from '../../core/thinkingPool.js'
import type { VectorStore } from '../../rag/vectorStore.js'
import { createLogger, type Logger } from '../../core/logger.js'
import { formatFacts, listFactScopes } from './factsView.js'
import { findQuotedMedia, type MediaDescriber } from './media.js'
import {
  TELEGRAM_THINKING_PLACEHOLDER,
  TELEGRAM_MESSAGE_MAX_LENGTH,
  TELEGRAM_EMPTY_RESPONSE,
  DEFAULT_THINKING_MESSAGES,
  THINKING_PREFIX,
  MEDIA_REACTION_NOTE,
} from '../../constants.js'

/** Splits text into chunks no longer than `max`, preferring to break on newline boundaries. */
function splitMessage(text: string, max: number): string[] {
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > max) {
    const newlineCut = remaining.lastIndexOf('\n', max)
    const cut = newlineCut > 0 ? newlineCut : max
    chunks.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut).replace(/^\n/, '')
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

export function createTelegramBot(
  token: string,
  chatbot: Chatbot,
  store: VectorStore,
  allowedIds: Set<number> = new Set(),
  logger: Logger = createLogger(),
  userNotes: Map<number, string[]> = new Map(),
  groupLore: Map<number, string[]> = new Map(),
  thinkingMessages: string[] = DEFAULT_THINKING_MESSAGES,
  thinkingPool?: ThinkingPool,
  adminIds: Set<number> = new Set(),
  describeMedia?: MediaDescriber,
) {
  const bot = new Bot(token)
  const activeSessions = new Map<number, string>()

  const getSession = (chatId: number) => activeSessions.get(chatId) ?? String(chatId)

  const isAllowed = (chatId: number, userId: number | undefined) => {
    if (allowedIds.size === 0) return true
    return allowedIds.has(chatId) || (userId !== undefined && allowedIds.has(userId))
  }

  const formatSpeaker = (from: { first_name?: string; username?: string } | undefined) => {
    const name = from?.first_name ?? 'Someone'
    return from?.username ? `${name} (@${from.username})` : name
  }

  const toSpeaker = (from: { id: number; first_name?: string; username?: string } | undefined) =>
    from
      ? { id: String(from.id), name: from.first_name ?? 'Someone', username: from.username }
      : undefined

  bot.on('message:text', async (ctx, next) => {
    if (!isAllowed(ctx.chat.id, ctx.from?.id)) return
    if (ctx.message.entities?.some((e) => e.type === 'bot_command')) return next()

    const sessionId = getSession(ctx.chat.id)
    let userMessage = ctx.message.text
    let chatOptions = {}

    // A reply to someone else's message (not the bot's own) carries context that isn't in
    // the conversation history — surface it explicitly so the model answers what was quoted
    // instead of just the bare tag.
    const quoted = ctx.message.reply_to_message
    const quotedIsBot = quoted?.from?.id !== undefined && quoted.from.id === ctx.me?.id
    const quotedText = !quotedIsBot && quoted && 'text' in quoted ? quoted.text : undefined
    const withQuote = (speaker: string | undefined, body: string) => {
      const attributed = speaker ? `${speaker}: ${body}` : body
      return quotedText
        ? `[Quoting ${formatSpeaker(quoted?.from)}: "${quotedText}"]\n${attributed}`
        : attributed
    }

    // Replying to a photo/video: the model can't see it, so it gets a description instead.
    const quotedMedia = describeMedia && quoted ? findQuotedMedia(quoted) : undefined

    const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup'
    if (isGroup) {
      const speaker = formatSpeaker(ctx.from)
      const speakerInfo = toSpeaker(ctx.from)
      // Members this message points at structurally: whoever's message is quoted, plus
      // "text mentions" (users without a username). @username mentions are resolved by name.
      const mentionedUserIds = [
        ...(quoted?.from?.id !== undefined && !quotedIsBot ? [quoted.from.id] : []),
        ...(ctx.message.entities ?? []).flatMap((e) =>
          e.type === 'text_mention' && e.user.id !== ctx.me?.id ? [e.user.id] : [],
        ),
      ].map(String)
      const mention = `@${ctx.me.username}`
      const isAddressed = ctx.message.text.includes(mention) || quotedIsBot

      if (!isAddressed) {
        // Not talking to the bot: remember the message (with attribution) but stay silent.
        chatbot
          .observe(`${speaker}: ${userMessage}`, sessionId, {
            loreScope: String(ctx.chat.id),
            speaker: speakerInfo,
          })
          .catch((err) => logger.error('telegram: failed to observe group message', err))
        return
      }

      userMessage = withQuote(speaker, userMessage.replaceAll(mention, '').trim())
      chatOptions = {
        loreScope: String(ctx.chat.id),
        speaker: speakerInfo,
        mentionedUserIds,
        userNotes: ctx.from ? userNotes.get(ctx.from.id) : undefined,
        personaLore: groupLore.get(ctx.chat.id),
      }
    } else if (quotedText) {
      userMessage = withQuote(undefined, userMessage)
    }

    // Groups get an in-character thinking line — LLM-generated from the pool when available,
    // otherwise a random static fallback. Private chats keep the plain placeholder.
    // The placeholder stays until the full reply is ready — no partial-stream edits.
    const randomStatic = () => thinkingMessages[Math.floor(Math.random() * thinkingMessages.length)]
    const thinkingLine = !isGroup
      ? undefined
      : (thinkingPool?.take(ctx.chat.id, groupLore.get(ctx.chat.id)) ??
        (thinkingMessages.length > 0 ? randomStatic() : undefined))
    const thinking = thinkingLine
      ? `${THINKING_PREFIX}${thinkingLine}`
      : TELEGRAM_THINKING_PLACEHOLDER
    const placeholder = await ctx.reply(thinking)
    if (quotedMedia && describeMedia) {
      const caption = await describeMedia(ctx.api, quotedMedia)
      const who = formatSpeaker(quoted?.from)
      const note = caption
        ? `[Quoting ${who}: ${quotedMedia.kind}${quotedMedia.isVideo ? ' (described from one frame)' : ''}. What it shows: "${caption}"]`
        : `[Quoting ${who}: ${quotedMedia.kind} that you could not view]`
      userMessage = `${note}\n${userMessage}`
      if (caption) chatOptions = { ...chatOptions, extraInstructions: [MEDIA_REACTION_NOTE] }
    }
    let response = ''

    for await (const chunk of chatbot.chat(userMessage, sessionId, chatOptions)) {
      response += chunk
    }

    const chunks = response.trim()
      ? splitMessage(response, TELEGRAM_MESSAGE_MAX_LENGTH)
      : [TELEGRAM_EMPTY_RESPONSE]
    await ctx.api.editMessageText(ctx.chat.id, placeholder.message_id, chunks[0]).catch(() => {})
    for (const chunk of chunks.slice(1)) {
      await ctx.reply(chunk).catch(() => {})
    }
  })

  bot.command('new', async (ctx) => {
    const chatId = ctx.chat.id
    const name = ctx.match?.trim() || String(Date.now())
    const sessionId = `${chatId}:${name}`
    activeSessions.set(chatId, sessionId)
    await ctx.reply(`Started new conversation: "${name}"`)
  })

  bot.command('clear', async (ctx) => {
    const chatId = ctx.chat.id
    const sessionId = getSession(chatId)
    await store.deleteBySession(sessionId)
    activeSessions.delete(chatId)
    await ctx.reply('Conversation cleared. Starting fresh.')
  })

  bot.command('sessions', async (ctx) => {
    const chatId = ctx.chat.id
    const prefix = String(chatId)
    const all = await store.listByType('chat')
    const ids = [...new Set(all.map((r) => r.sessionId))].filter(
      (id) => id === prefix || id.startsWith(`${prefix}:`),
    )
    if (ids.length === 0) {
      await ctx.reply('No conversations found.')
      return
    }
    const current = getSession(chatId)
    const lines = ids.map((id) => {
      const label = id === prefix ? 'default' : id.slice(prefix.length + 1)
      return `• ${label}${id === current ? ' ✓' : ''}`
    })
    await ctx.reply(`Your conversations:\n${lines.join('\n')}\n\nUse /switch <name> to switch.`)
  })

  bot.command('switch', async (ctx) => {
    const chatId = ctx.chat.id
    const name = ctx.match?.trim()
    if (!name) {
      await ctx.reply('Usage: /switch <name> (or /switch default)')
      return
    }
    const sessionId = name === 'default' ? String(chatId) : `${chatId}:${name}`
    activeSessions.set(chatId, sessionId)
    await ctx.reply(`Switched to conversation: "${name}"`)
  })

  // Admin-only fact browser. Private chat only, and silent for everyone else (and when no
  // admins are configured), so the command's existence isn't revealed in groups.
  const isAdminPrivate = (ctx: Context) =>
    ctx.chat?.type === 'private' && ctx.from !== undefined && adminIds.has(ctx.from.id)

  // The group's display name, when the bot can still see the chat; callers fall back to the id.
  const chatTitle = (ctx: Context, scope: string) =>
    ctx.api
      .getChat(Number(scope))
      .then((chat) => ('title' in chat ? chat.title : undefined))
      .catch(() => undefined)

  const sendFacts = async (ctx: Context, scope: string) => {
    const lore = await store.listByType('lore')
    const title = await chatTitle(ctx, scope)
    for (const chunk of splitMessage(
      formatFacts(lore, scope, title),
      TELEGRAM_MESSAGE_MAX_LENGTH,
    )) {
      await ctx.reply(chunk)
    }
  }

  bot.command('facts', async (ctx) => {
    if (!isAdminPrivate(ctx)) return
    const arg = ctx.match?.trim()
    if (arg) {
      if (!/^-?\d+$/.test(arg)) {
        await ctx.reply('Usage: /facts (pick from the list) or /facts <group id>')
        return
      }
      await sendFacts(ctx, arg)
      return
    }
    const scopes = listFactScopes(await store.listByType('lore'))
    if (scopes.length === 0) {
      await ctx.reply('No facts recorded in any group yet.')
      return
    }
    const rows = await Promise.all(
      scopes.map(async ({ scope, count }) => {
        const title = await chatTitle(ctx, scope)
        return [{ text: `${title ?? scope} (${count})`, callback_data: `facts:${scope}` }]
      }),
    )
    await ctx.reply('Which group?', { reply_markup: { inline_keyboard: rows } })
  })

  bot.callbackQuery(/^facts:(-?\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {})
    if (!isAdminPrivate(ctx)) return
    await sendFacts(ctx, ctx.match[1])
  })

  bot.catch((err) => logger.error('telegram: unhandled bot error', err))

  return bot
}
