/**
 * T276 — A/B Test Engine Routes
 *
 * GET  /api/ab-tests             — list tests for org
 * POST /api/ab-tests             — create test
 * GET  /api/ab-tests/:id         — get test details
 * GET  /api/ab-tests/:id/results — get test results
 * POST /api/ab-tests/:id/pause   — pause test
 * POST /api/ab-tests/:id/complete — complete/end test
 */

import { Router, type Request, type Response } from "express";
import {
  createTest,
  getTest,
  listTests,
  getResults,
  getVariant,
  type AbTest,
} from "./services/abTestEngine";
import { AB_TEST_ID_TAKEN_COPY, AbTestIdTakenError } from "./services/abTestRefusals";
import { Errors } from "./utils/errors";
import { answerWriteFailure } from "./utils/writeFailure";
import { z } from "zod";
import { routeParam } from "./utils/routeParams";

const router = Router();

/*
 * The create body (census slice 32). The route checked only that four fields
 * were truthy, that `variants` had two entries and that their `weight`s summed
 * to about 100 — by `s + (v.weight ?? 0)`, so string weights were
 * concatenated. Nothing checked a variant's shape, that variant ids were
 * distinct (results are tallied by variant id, so two variants sharing one
 * would pool their outcomes), or that `metric` was one the engine computes.
 * A body that fails this is the caller's 400 `invalid_fields`, naming the
 * fields; the engine's id-collision refusal is a 409 by class; anything else
 * is a fault and a logged 500. All three used to be a 400 in the thrower's
 * own words.
 */
const variantSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(""),
  weight: z.number().finite().min(0).max(100),
  templateId: z.string().max(200).optional(),
  aiGenerated: z.boolean().optional(),
});
const createTestSchema = z
  .object({
    id: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(200),
    variants: z.array(variantSchema).min(2, "Must have at least 2 variants").max(20),
    metric: z.enum(["open_rate", "response_rate", "conversion_rate"]),
  })
  .superRefine((v, ctx) => {
    const total = v.variants.reduce((sum, variant) => sum + variant.weight, 0);
    if (Math.abs(total - 100) > 1) {
      ctx.addIssue({ code: "custom", path: ["variants"], message: "Variant weights must sum to 100" });
    }
    const ids = v.variants.map((variant) => variant.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["variants"], message: "Variant ids must be distinct" });
    }
  });


router.get("/", async (req: Request, res: Response) => {
  const org = req.organization;
  const tests = await listTests(org.id);
  res.json({ tests });
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const body = createTestSchema.parse(req.body);
    const test = await createTest({ ...body, orgId: org.id });
    res.status(201).json(test);
  } catch (err) {
    if (err instanceof AbTestIdTakenError) {
      return Errors.conflict(res, AB_TEST_ID_TAKEN_COPY, { code: err.code });
    }
    answerWriteFailure(res, err, "A/B test");
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const test = await getTest(routeParam(req.params.id), req.organization.id);
  if (!test) return Errors.notFound(res, "Test");
  res.json(test);
});

router.get("/:id/results", async (req: Request, res: Response) => {
  const test = await getTest(routeParam(req.params.id), req.organization.id);
  if (!test) return Errors.notFound(res, "Test");
  const results = await getResults(test);
  res.json(results);
});

router.get("/:id/variant/:leadId", async (req: Request, res: Response) => {
  const test = await getTest(routeParam(req.params.id), req.organization.id);
  if (!test) return Errors.notFound(res, "Test");
  const leadId = parseInt(routeParam(req.params.leadId));
  if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
  const variant = getVariant(test, leadId);
  res.json({ variant });
});

export default router;
