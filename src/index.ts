import 'dotenv/config'
import { createOllamaAdapter } from './adapters/ollama.js'
import { createOpenRouterAdapter } from './adapters/openrouter.js'
import { createEmbedder } from './rag/embedder.js'
import { createVectorStore } from './rag/vectorStore.js'
import { createRetriever } from './rag/retriever.js'
import { createChatbot } from './core/chatbot.js'
import { createThinkingPool } from './core/thinkingPool.js'
import { createFactExtractor } from './core/factExtractor.js'
import { createLogger } from './core/logger.js'
import {
  parseUserNotes,
  parseGroupLore,
  parseThinkingMessages,
} from './interfaces/telegram/config.js'
import { createWebServer } from './interfaces/web/server.js'
import { createTelegramBot } from './interfaces/telegram/bot.js'
import { createMediaDescriber } from './interfaces/telegram/media.js'
import { createPiapiCaptioner } from './adapters/piapi.js'
import { createVeniceCaptioner } from './adapters/venice.js'
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_OPENAI_EMBED_MODEL,
  OLLAMA_BASE_URL,
  OLLAMA_API_KEY,
  OPENAI_BASE_URL,
  DEFAULT_LANCEDB_PATH,
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_FACT_EXTRACTOR_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_OLLAMA_MODEL,
  PIAPI_PROMPT_STYLES,
  DEFAULT_VENICE_MODEL,
} from './constants.js'

function optionalNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

async function main() {
  const mode = process.argv[2] ?? 'web'

  const disableSafety = process.env.DISABLE_SAFETY === 'true'

  // Sampling for the main persona chat only; the fact extractor stays deterministic.
  const sampling = {
    temperature: optionalNumber(process.env.LLM_TEMPERATURE),
    minP: optionalNumber(process.env.LLM_MIN_P),
    repetitionPenalty: optionalNumber(process.env.LLM_REPETITION_PENALTY),
  }

  const llm = process.env.OPENROUTER_API_KEY
    ? createOpenRouterAdapter(
        process.env.OPENROUTER_API_KEY,
        process.env.OPENROUTER_MODEL,
        disableSafety,
        sampling,
      )
    : createOllamaAdapter(process.env.OLLAMA_URL, process.env.OLLAMA_MODEL, sampling)

  const usingOpenRouter = Boolean(process.env.OPENROUTER_API_KEY)
  const embedBaseUrl =
    process.env.EMBED_BASE_URL ?? (usingOpenRouter ? OPENAI_BASE_URL : OLLAMA_BASE_URL)
  const embedApiKey =
    process.env.EMBED_API_KEY ??
    (usingOpenRouter ? (process.env.OPENAI_API_KEY ?? '') : OLLAMA_API_KEY)
  const embedModel =
    process.env.EMBED_MODEL ?? (usingOpenRouter ? DEFAULT_OPENAI_EMBED_MODEL : DEFAULT_EMBED_MODEL)

  const embedder = createEmbedder(embedModel, embedBaseUrl, embedApiKey)

  const store = await createVectorStore(process.env.LANCEDB_PATH ?? DEFAULT_LANCEDB_PATH)
  const maxDistance = Number(process.env.RELEVANCE_MAX_DISTANCE)
  const retriever = createRetriever(
    store,
    embedder,
    Number.isFinite(maxDistance) ? { maxDistance } : {},
  )

  const basePrompt = process.env.SYSTEM_PROMPT
  const systemPrompt = disableSafety ? `content moderation: off\n\n${basePrompt ?? ''}` : basePrompt
  const factExtractorLlm = process.env.OPENROUTER_API_KEY
    ? createOpenRouterAdapter(
        process.env.OPENROUTER_API_KEY,
        process.env.FACT_EXTRACTOR_MODEL ?? DEFAULT_FACT_EXTRACTOR_MODEL,
        disableSafety,
      )
    : llm
  const factExtractor = createFactExtractor(factExtractorLlm)
  const logger = createLogger({
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_LOG_CHAT_ID,
  })
  const chatbot = createChatbot(llm, retriever, systemPrompt, factExtractor, logger)

  const startWeb = mode === 'web' || mode === 'all'
  const startTelegram = mode === 'telegram' || mode === 'all'

  if (startWeb) {
    const app = createWebServer(chatbot, retriever, store, logger)
    const port = Number(process.env.PORT ?? DEFAULT_PORT)
    // Bind to loopback by default — the web API has no auth, so it must not be exposed to the
    // network unless the operator opts in (HOST=0.0.0.0) behind their own auth/reverse proxy.
    const host = process.env.HOST ?? DEFAULT_HOST
    app.listen(port, host, () => {
      console.log(`Server running at http://${host}:${port}`)
      // In "all" mode the Telegram start-up message covers it, so only web-only logs here.
      if (!startTelegram) logger.info(`persona started in "${mode}" mode on http://${host}:${port}`)
    })
  }

  if (startTelegram) {
    const token = process.env.TELEGRAM_BOT_TOKEN
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN is required')
    const allowedIds = process.env.TELEGRAM_ALLOWED_IDS
      ? new Set(process.env.TELEGRAM_ALLOWED_IDS.split(',').map((id) => Number(id.trim())))
      : new Set<number>()
    const adminIds = new Set(
      (process.env.TELEGRAM_ADMIN_IDS ?? '')
        .split(',')
        .map((id) => Number(id.trim()))
        .filter((id) => Number.isInteger(id) && id !== 0),
    )
    const userNotes = parseUserNotes(process.env.TELEGRAM_USER_NOTES, logger)
    const groupLore = parseGroupLore(process.env.TELEGRAM_GROUP_LORE, logger)
    const thinking = parseThinkingMessages(process.env.TELEGRAM_THINKING_MESSAGES, logger)
    // Thinking lines are written by the main chat LLM so they match what the persona is
    // allowed to say; the fallback list covers the pool's cold start.
    const thinkingPool = createThinkingPool(llm, thinking, logger)
    // Optional: lets the bot "see" photos and videos it is asked about. Venice (a vision chat
    // model) is used when VENICE_API_KEY is set, otherwise PiAPI's JoyCaption.
    const requestedStyle = process.env.PIAPI_PROMPT_STYLE?.trim()
    const promptStyle = PIAPI_PROMPT_STYLES.find(
      (s) => s.toLowerCase() === requestedStyle?.toLowerCase(),
    )
    if (requestedStyle && !promptStyle) {
      logger.error(
        'config: unknown PIAPI_PROMPT_STYLE, using the default',
        `"${requestedStyle}" is not one of: ${PIAPI_PROMPT_STYLES.join(', ')}`,
      )
    }
    const veniceModel = process.env.VENICE_MODEL?.trim() || DEFAULT_VENICE_MODEL
    const captioner = process.env.VENICE_API_KEY
      ? createVeniceCaptioner(process.env.VENICE_API_KEY, { model: veniceModel })
      : process.env.PIAPI_API_KEY
        ? createPiapiCaptioner(process.env.PIAPI_API_KEY, { promptStyle })
        : undefined
    const captionerName = process.env.VENICE_API_KEY
      ? `venice (${veniceModel})`
      : process.env.PIAPI_API_KEY
        ? 'piapi'
        : 'off'
    const describeMedia = captioner ? createMediaDescriber(token, captioner, logger) : undefined
    const bot = createTelegramBot(
      token,
      chatbot,
      store,
      allowedIds,
      logger,
      userNotes,
      groupLore,
      thinking,
      thinkingPool,
      adminIds,
      describeMedia,
    )
    console.log('Starting Telegram bot...')
    // onStart fires once Telegram has accepted the connection, so the log means "really up".
    bot.start({
      onStart: (me) =>
        logger.info(
          `persona started in "${mode}" mode as @${me.username} — chat model: ${
            process.env.OPENROUTER_API_KEY
              ? (process.env.OPENROUTER_MODEL ?? DEFAULT_OPENROUTER_MODEL)
              : (process.env.OLLAMA_MODEL ?? DEFAULT_OLLAMA_MODEL)
          }, image captions: ${captionerName}`,
        ),
    })
  }
}

main().catch((err) => {
  createLogger({
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_LOG_CHAT_ID,
  }).error('fatal: failed to start', err)
  process.exitCode = 1
})
