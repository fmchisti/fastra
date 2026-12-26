import { existsSync } from "node:fs";
import { createRailwayContext, type ProjectDefinition, project } from "railway/iac";
import { describe, expect, it } from "vitest";
import railway, { partial } from "../.railway/railway.ts";

const definition = async (): Promise<ProjectDefinition> =>
  railway(createRailwayContext({ command: "plan", projectName: "shop", environment: "production" }), project);

describe("Railway configuration", () => {
  it("manages one service and nothing else in the project", async () => {
    const { name, resources, variables } = await definition();

    // A named partial deletes only what it declared: a database added in the dashboard stays
    expect(partial).toBe("api");
    expect(name).toBe("shop");
    expect(resources).toHaveLength(1);
    expect(resources?.[0]).toMatchObject({ type: "service", address: "service.api" });
    // Variables hold secrets: they stay in Railway, and applying this file never removes one
    expect(variables).toEqual({ managed: false });
  });

  it("builds the Dockerfile, which Railway uses whenever the repository has one", async () => {
    const [api] = (await definition()).resources ?? [];

    expect(existsSync("Dockerfile")).toBe(true);
    expect(api).toMatchObject({ build: { builder: "DOCKERFILE" } });
    // The image's CMD starts the app without a shell, so SIGTERM reaches it
    expect(api).not.toHaveProperty("deploy.startCommand");
  });

  it("checks liveness, and leaves the app its shutdown time before the container is killed", async () => {
    const [api] = (await definition()).resources ?? [];

    // Railway keeps checking after the deploy and restarts a replica that fails: a database outage
    // must not restart the API, so this is not /api/health/ready
    expect(api).toMatchObject({
      deploy: { healthcheckPath: "/api/health", restartPolicyType: "ON_FAILURE" },
    });
    // SHUTDOWN_TIMEOUT_SECONDS defaults to 10
    expect(api).toMatchObject({ deploy: { drainingSeconds: 15 } });
  });
});
