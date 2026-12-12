import { Router } from "express";
import { prisma } from "../../config/database.js";
import { getRedisClient } from "../../config/redis.js";
import { checkStorageConnection } from "../../services/storageService.js";

const router = Router();

router.get("/", async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;

  res.json({
    status: "ok",
    service: "CloudVault API",
    database: "connected",
  });
});

router.get("/ready", async (_req, res) => {
  let dependency = "database";
  try {
    await prisma.$queryRaw`SELECT 1`;
    dependency = "redis";
    const redis = getRedisClient();
    if (!redis) throw new Error("Redis is disabled");
    if (redis.status === "wait") {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          redis.connect(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Redis readiness timed out")),
              2_000,
            );
            timeout.unref();
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    if (redis.status !== "ready") throw new Error("Redis is not ready");
    await redis.ping();
    dependency = "storage";
    await checkStorageConnection();
    res.status(200).json({ success: true, data: { status: "ready" } });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "readiness_check_failed",
        dependency,
        errorName: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    res.status(503).json({
      success: false,
      data: { status: "unavailable" },
    });
  }
});

export default router;