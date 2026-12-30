import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  getActiveCategoryBySlug,
  getPublicImpact,
  listActiveAreas,
  listActiveCategories,
} from "../services/catalog.js";

const PUBLIC_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=60";

const noQuerySchema = z.strictObject({});

function getStringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function setCacheable(res: Response): void {
  res.setHeader("Cache-Control", PUBLIC_CACHE_CONTROL);
}

/**
 * Public catalog reads. No session is required and only active, non-deleted
 * rows are ever returned; admin mutations live in later sections.
 */
export const publicRouter = Router();

publicRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

publicRouter.get("/categories", async (req: Request, res: Response, next) => {
  try {
    noQuerySchema.parse(req.query);
    const data = await listActiveCategories();
    setCacheable(res);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/categories/:slug", async (req: Request, res: Response, next) => {
  try {
    noQuerySchema.parse(req.query);
    const data = await getActiveCategoryBySlug(getStringParam(req.params.slug));
    setCacheable(res);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/areas", async (req: Request, res: Response, next) => {
  try {
    noQuerySchema.parse(req.query);
    const data = await listActiveAreas();
    setCacheable(res);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

publicRouter.get("/impact", async (req: Request, res: Response, next) => {
  try {
    noQuerySchema.parse(req.query);
    const data = await getPublicImpact();
    setCacheable(res);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});
