import { Inject, Logger, type OnApplicationShutdown, Module } from "@nestjs/common";
import { Redis } from "ioredis";
import { HealthController, REDIS_CLIENT } from "./health.controller.js";

/**
 * Liveness (`GET /health`) and readiness (`GET /health/ready`). The readiness probe owns ONE Redis
 * connection, created only when REDIS_URL is set: lazyConnect defers connecting to the first probe and
 * without an offline queue a command on a dead Redis is rejected instead of queued.
 */
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: (): Redis | null => {
        const url = process.env["REDIS_URL"];
        if (!url) return null;
        const logger = new Logger(HealthModule.name);
        try {
          const client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false });
          // Without a listener ioredis prints the whole error stack on every failed connection attempt.
          client.on("error", (err: Error & { code?: string }) => logger.warn(`redis readiness client error (${err.code ?? err.name})`));
          return client;
        } catch (err) {
          logger.error(`redis readiness client not created (${err instanceof Error ? err.name : "unknown"})`);
          return null;
        }
      },
    },
  ],
  controllers: [HealthController],
})
export class HealthModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis | null) {}

  onApplicationShutdown(): void {
    this.redis?.disconnect();
  }
}
