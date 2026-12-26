import { defineRailway, project, service } from "railway/iac";

/**
 * Railway settings for the API service. Railway does not read this file when it deploys:
 * `pnpm deploy:config` (railway config apply) shows what would change and applies it.
 *
 * The name makes this file a partial: it manages the service below and nothing else, so a
 * database, Redis, or bucket added in the dashboard is never deleted by an apply.
 */
export const partial = "api";

export default defineRailway((ctx) => {
  // The service's name in Railway. Created by the first apply when it does not exist.
  const api = service("api", {
    // Railway builds with the Dockerfile whenever the repository has one. Its CMD starts the app.
    build: { builder: "DOCKERFILE" },
    deploy: {
      // @setup-if orm!=none
      // Runs in the new image before it replaces the old one. A failed migration stops the deploy.
      preDeployCommand: ["pnpm db:migrate:deploy"],
      // @setup-endif
      // Liveness, not /api/health/ready: Railway keeps checking after the deploy and restarts a
      // replica that fails, and restarting the API does not bring a database back.
      healthcheckPath: "/api/health",
      healthcheckTimeout: 60,
      restartPolicyType: "ON_FAILURE",
      // Seconds between SIGTERM and SIGKILL. Keep it above SHUTDOWN_TIMEOUT_SECONDS (10).
      drainingSeconds: 15,
    },
  });

  return project(ctx.projectName ?? "api", {
    // Variables stay in Railway (they hold secrets): an apply never reads, writes, or removes one
    variables: { managed: false },
    resources: [api],
  });
});
