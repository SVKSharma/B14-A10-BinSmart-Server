import type { Request, Response } from "express";
import { pingDatabase } from "../config/database.js";
import { env } from "../config/env.js";

export function rootStatusHandler(_req: Request, res: Response): void {
  res.status(200).json({
    success: true,
    message: "Bin Smart Server is running",
    service: "bin-smart-server",
    health: "/api/health",
  });
}

export async function healthHandler(_req: Request, res: Response): Promise<void> {
  try {
    await pingDatabase();
  } catch {
    res.status(503).json({
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Database is not available",
      },
    });
    return;
  }

  res.status(200).json({
    data: {
      status: "ok",
      service: "bin-smart-server",
      environment: env.nodeEnv,
      database: "connected",
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
}
