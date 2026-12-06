// Public "project" trees — owner-approved contribution. See projects.service.ts.
// Person/relationship edits inside a project go through the normal /persons and
// /relationships routes with X-Act-Family (authorised in actAsFamily).
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { asyncHandler } from '../middleware/asyncHandler'
import { validate } from '../middleware/validate'
import {
  createProject, listMyTrees, getPublicTree, myAccess,
  requestToContribute, listRequests, decideRequest, removeContributor,
  type CreateProjectInput,
} from '../services/projects.service'

const router = Router()

const createSchema = z.object({
  name:        z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).nullish(),
  root: z.object({
    full_name:  z.string().trim().min(1).max(120),
    gender:     z.enum(['male', 'female', 'other', 'unknown']).nullish(),
    birth_year: z.number().int().min(1).max(3000).nullish(),
    death_year: z.number().int().min(1).max(3000).nullish(),
  }),
})

const requestSchema = z.object({ message: z.string().trim().max(500).nullish() })

const id = (req: Request, key = 'id') => req.params[key] as string

// ── Signed-in ──────────────────────────────────────────────────────────────
// Registered before the public /:id route so "mine" isn't read as an id.

/** Trees the signed-in user can edit: their own family + projects they're in. */
router.get('/mine', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json({ trees: await listMyTrees(req.user.userId) })
}))

/** Create a public tree you own (no node of your own required). */
router.post('/', requireAuth, validate(createSchema), asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(await createProject(req.user.userId, req.validated as CreateProjectInput))
}))

/** Your role on a project, and whether a request of yours is pending. */
router.get('/:id/access', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json(await myAccess(id(req), req.user.userId))
}))

router.post('/:id/requests', requireAuth, validate(requestSchema), asyncHandler(async (req: Request, res: Response) => {
  const { message } = req.validated as { message?: string | null }
  res.status(201).json(await requestToContribute(id(req), req.user.userId, message))
}))

/** Pending contribution requests — owner/maintainers only. */
router.get('/:id/requests', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json({ requests: await listRequests(id(req), req.user.userId) })
}))

router.post('/:id/requests/:requestId/approve', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json(await decideRequest(id(req), id(req, 'requestId'), req.user.userId, true))
}))

router.post('/:id/requests/:requestId/decline', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json(await decideRequest(id(req), id(req, 'requestId'), req.user.userId, false))
}))

router.delete('/:id/contributors/:userId', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  res.json(await removeContributor(id(req), id(req, 'userId'), req.user.userId))
}))

// ── Public ─────────────────────────────────────────────────────────────────

/** Public card: name, owner, size, contributors. Any public non-community tree. */
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await getPublicTree(id(req)))
}))

export default router
