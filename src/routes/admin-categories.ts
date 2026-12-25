import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthContext } from "../middleware/auth.js";
import { AppError } from "../lib/errors.js";
import {
  adminCategoryCreateSchema,
  adminCategoryListQuerySchema,
  adminCategoryUpdateSchema,
  createAdminCategory,
  deleteAdminCategory,
  getAdminCategory,
  listAdminCategories,
  updateAdminCategory,
} from "../services/admin-categories.js";

function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return req.auth;
}

function getStringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Admin-only waste category CRUD. Every route requires an authenticated
 * admin session (role read from the database on each request by requireAuth);
 * responses are never cached.
 */
export const adminCategoriesRouter = Router();

adminCategoriesRouter.use((_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

adminCategoriesRouter.use(requireAuth(), requireRole("admin"));

adminCategoriesRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = adminCategoryListQuerySchema.parse(req.query);
    const result = await listAdminCategories(query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

adminCategoriesRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = adminCategoryCreateSchema.parse(req.body);
    const created = await createAdminCategory({ actorId: auth.userId, data });
    res.status(201).json({ data: created });
  } catch (error) {
    next(error);
  }
});

adminCategoriesRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    const data = await getAdminCategory(getStringParam(req.params.id));
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

adminCategoriesRouter.patch("/:id", async (req: Request, res: Response, next) => {
  try {
    const auth = getAuthContext(req);
    const data = adminCategoryUpdateSchema.parse(req.body);
    const updated = await updateAdminCategory({
      actorId: auth.userId,
      categoryId: getStringParam(req.params.id),
      data,
    });
    res.json({ data: updated });
  } catch (error) {
    next(error);
  }
});

adminCategoriesRouter.delete("/:id", async (req: Request, res: Response, next) => {
  try {
    const result = await deleteAdminCategory(getStringParam(req.params.id));
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});
