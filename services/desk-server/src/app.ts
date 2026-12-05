import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { fleetRouter } from "./routes/fleetApi.ts";
import type { FleetDeps } from "./routes/fleetApi.ts";
import { x402Router } from "./routes/x402Signals.ts";
import type { X402Deps } from "./routes/x402Signals.ts";

export function createApp(o: { fleet: FleetDeps; x402: X402Deps; corsOrigin?: string; rateLimitPerMin?: number }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use(cors({ origin: o.corsOrigin ? o.corsOrigin.split(",").map((s) => s.trim()) : false }));
  app.use(rateLimit({ windowMs: 60_000, limit: o.rateLimitPerMin ?? 60, standardHeaders: true, legacyHeaders: false }));
  app.use(express.json({ limit: "10kb" }));
  app.use(x402Router(o.x402));
  app.use(fleetRouter(o.fleet));
  return app;
}
