import express, { type Request, type Response, type NextFunction } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import dotenv from 'dotenv'
import pinoHttp from 'pino-http'
import { ZodError } from 'zod'
import { testConnection } from './utils/db'
import { logger } from './utils/logger'
import { isAppError } from './utils/errors'
import { runMigrations } from '../database/migrate'
import { seedCommunityFields } from '../database/seedCommunityFields'
import { backfillFamilyHeadsOnce } from './services/familyHead.service'
import { backfillPhotosToR2Once } from './utils/r2'
import authRoutes          from './routes/auth.routes'
import personsRoutes       from './routes/persons.routes'
import relationshipsRoutes from './routes/relationships.routes'
import graphRoutes         from './routes/graph.routes'
import searchRoutes        from './routes/search.routes'
import inviteRoutes        from './routes/invite.routes'
import mergesRoutes        from './routes/merges.routes'
import notificationsRoutes from './routes/notifications.routes'
import historyRoutes       from './routes/history.routes'
import communityRoutes     from './routes/community.routes'
import familyRoutes        from './routes/family.routes'
import photosRoutes        from './routes/photos.routes'
import projectsRoutes      from './routes/projects.routes'

dotenv.config()

const app = express()
const PORT = process.env.PORT ?? 4000

// On Render/Railway/Vercel the app sits behind a reverse proxy, so the real
// client IP arrives in the X-Forwarded-For header. Trust the first proxy hop so
// rate limiting (and request logging) key off the real IP, not the proxy's.
app.set('trust proxy', 1)

app.use(helmet())
const allowedOrigins = (process.env.FRONTEND_URL ?? 'http://localhost:3000,http://localhost:5173')
  .split(',').map(o => o.trim())

// CORS_PATTERN accepts a regex string (e.g. \.vercel\.app$) to allow dynamic
// preview URLs (Vercel preview deployments) without listing every one explicitly.
const corsPattern = process.env.CORS_PATTERN ? new RegExp(process.env.CORS_PATTERN) : null

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true)
    if (allowedOrigins.includes(origin)) return cb(null, true)
    if (corsPattern?.test(origin)) return cb(null, true)
    cb(new Error(`CORS: origin ${origin} not allowed`))
  },
  credentials: true,
}))
// Photo uploads arrive as base64 data URLs inside the JSON body (480px JPEG
// + 96px thumb ≈ up to ~150 KB) — the express default of 100kb rejects them.
app.use(express.json({ limit: '2mb' }))

app.use(pinoHttp({
  logger,
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error'
    if (res.statusCode >= 400) return 'warn'
    return 'info'
  },
  redact: ['req.headers.authorization'],
  autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ping' },
}))

// Cheap liveness ping for an external keep-alive (UptimeRobot / cron-job.org) to
// hit every ~10 min so Render's free tier doesn't spin the container down. No DB
// work on purpose — this only warms the Node process; use /health for the real
// readiness check that also verifies the database.
app.get('/ping', (_req, res) => { res.json({ status: 'alive', timestamp: new Date().toISOString() }) })

app.get('/health', async (_req, res) => {
  try {
    await testConnection()
    res.json({ status: 'ok', db: 'connected', timestamp: new Date().toISOString() })
  } catch (err) {
    res.status(503).json({ status: 'error', db: 'disconnected', error: String(err) })
  }
})

app.use('/api/auth',          authRoutes)
app.use('/api/persons',       personsRoutes)
app.use('/api/relationships', relationshipsRoutes)
app.use('/api/graph',         graphRoutes)
app.use('/api/search',        searchRoutes)
app.use('/api/invite',        inviteRoutes)
app.use('/api/merges',        mergesRoutes)
app.use('/api/notifications', notificationsRoutes)
app.use('/api/family',        historyRoutes)
app.use('/api/community',     communityRoutes)
app.use('/api/family',        familyRoutes)
app.use('/api/photos',        photosRoutes)
app.use('/api/projects',      projectsRoutes)

// Global error handler. Recognises:
//   • ZodError     → 400 with the first issue's message
//   • AppError     → its own status + message (+ optional `code`)
//   • anything else → 500 (logged at error level)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid request', code: 'invalid_request' })
    return
  }
  if (isAppError(err)) {
    if (err.status >= 500) logger.error({ err }, 'app error')
    else logger.warn({ status: err.status, code: err.code, message: err.message }, 'app error')
    res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) })
    return
  }
  // Postgres unique-violation on the 1:1 ownership indexes (028): a concurrent
  // claim lost the race. Surface it as a clean 409 rather than a confusing 500.
  if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
    const constraint = (err as { constraint?: string }).constraint
    if (constraint === 'uq_persons_claimed_by' || constraint === 'uq_users_person_id') {
      logger.warn({ constraint }, 'ownership uniqueness violation')
      res.status(409).json({ error: 'This node has already been claimed', code: 'claimed_node' })
      return
    }
  }
  logger.error({ err }, 'unhandled error')
  res.status(500).json({ error: 'Internal server error' })
})

async function start() {
  try {
    await testConnection()
    logger.info('connected to PostgreSQL')
    const dbUrl = process.env.DATABASE_URL
    if (!dbUrl) throw new Error('DATABASE_URL environment variable is not set')
    await runMigrations(dbUrl)
    // Auto-seed community dropdown lists (gotra/village). Idempotent + never
    // clobbers admin edits; a failure must not block the server from starting.
    try {
      await seedCommunityFields()
    } catch (err) {
      logger.warn({ err }, 'community field seed skipped')
    }
    app.listen(PORT, () => {
      logger.info({ port: PORT }, 'server started')
      // One-time family_head_id backfill for pre-existing data. Runs in the
      // background so it never delays startup or the health check; self-guards
      // via a schema_migrations marker, retries next boot on failure.
      backfillFamilyHeadsOnce().catch(err =>
        logger.error({ err }, 'family-head backfill failed (will retry next boot)'))
      // One-time move of inline data-URL photos into R2. Self-guards via a
      // schema_migrations marker; retries next boot on failure.
      backfillPhotosToR2Once().catch(err =>
        logger.error({ err }, 'R2 photo backfill failed (will retry next boot)'))
    })
  } catch (err) {
    logger.error({ err }, 'failed to start server')
    process.exit(1)
  }
}

start()
