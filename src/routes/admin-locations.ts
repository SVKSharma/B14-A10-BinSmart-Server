import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  adminAreaCreateSchema,
  adminAreaListQuerySchema,
  adminAreaUpdateSchema,
  adminCenterCreateSchema,
  adminCenterListQuerySchema,
  adminCenterUpdateSchema,
  createAdminArea,
  createAdminCenter,
  deleteAdminArea,
  deleteAdminCenter,
  getAdminArea,
  getAdminCenter,
  listAdminAreas,
  listAdminCenters,
  updateAdminArea,
  updateAdminCenter,
} from "../services/admin-locations.js";

function getStringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function adminOnlyRouter(): Router {
  const router = Router();
  router.use((_req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  router.use(requireAuth(), requireRole("admin"));
  return router;
}

/**
 * Admin-only service area CRUD (`/api/admin/areas`). Every route requires an
 * authenticated admin session and responses are never cached.
 */
export const adminAreasRouter = adminOnlyRouter();

adminAreasRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = adminAreaListQuerySchema.parse(req.query);
    res.json(await listAdminAreas(query));
  } catch (error) {
    next(error);
  }
});

adminAreasRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const data = adminAreaCreateSchema.parse(req.body);
    res.status(201).json({ data: await createAdminArea(data) });
  } catch (error) {
    next(error);
  }
});

adminAreasRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    res.json({ data: await getAdminArea(getStringParam(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

adminAreasRouter.patch("/:id", async (req: Request, res: Response, next) => {
  try {
    const data = adminAreaUpdateSchema.parse(req.body);
    res.json({
      data: await updateAdminArea(getStringParam(req.params.id), data),
    });
  } catch (error) {
    next(error);
  }
});

adminAreasRouter.delete("/:id", async (req: Request, res: Response, next) => {
  try {
    res.json({ data: await deleteAdminArea(getStringParam(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

/**
 * Admin-only recycling center CRUD (`/api/admin/recycling-centers`). Every
 * route requires an authenticated admin session and responses are never cached.
 */
export const adminCentersRouter = adminOnlyRouter();

adminCentersRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const query = adminCenterListQuerySchema.parse(req.query);
    res.json(await listAdminCenters(query));
  } catch (error) {
    next(error);
  }
});

adminCentersRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const data = adminCenterCreateSchema.parse(req.body);
    res.status(201).json({ data: await createAdminCenter(data) });
  } catch (error) {
    next(error);
  }
});

adminCentersRouter.get("/:id", async (req: Request, res: Response, next) => {
  try {
    res.json({ data: await getAdminCenter(getStringParam(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

adminCentersRouter.patch("/:id", async (req: Request, res: Response, next) => {
  try {
    const data = adminCenterUpdateSchema.parse(req.body);
    res.json({
      data: await updateAdminCenter(getStringParam(req.params.id), data),
    });
  } catch (error) {
    next(error);
  }
});

adminCentersRouter.delete("/:id", async (req: Request, res: Response, next) => {
  try {
    res.json({ data: await deleteAdminCenter(getStringParam(req.params.id)) });
  } catch (error) {
    next(error);
  }
});
