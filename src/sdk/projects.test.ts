import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StubServer } from "../../test/support/stub-server.js";
import { ComfyLow, PROJECT_ID_HEADER } from "../low/index.js";
import { BASE_URL_ENV_VAR, Comfy } from "./client.js";
import { CREDENTIALS_ENV_VAR } from "./credentials.js";
import { ComfyError, Forbidden, NotFound } from "./exceptions.js";

describe("projects", () => {
  let server: StubServer;

  beforeEach(async () => {
    server = new StubServer();
    await server.start();
    vi.stubEnv(BASE_URL_ENV_VAR, server.baseUrl);
    vi.stubEnv(CREDENTIALS_ENV_VAR, "k");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.stop();
  });

  function submitted(): (string | null)[] {
    return server.state.projectIdHeaders
      .filter((r) => r.method === "POST" && r.path === "/api/v2/jobs")
      .map((r) => r.value);
  }

  describe("X-Comfy-Project-ID", () => {
    it("sends the client default on submit", async () => {
      const client = new Comfy({ projectId: "p-default" });
      await client.submit(client.workflows.fromJson({ "1": {} }));
      expect(submitted()).toEqual(["p-default"]);
    });

    it("lets a per-call projectId win over the default on submit and run", async () => {
      const client = new Comfy({ projectId: "p-default" });
      await client.submit(client.workflows.fromJson({ "1": {} }), { projectId: "p-call" });
      await client.run(client.workflows.fromJson({ "1": {} }), { projectId: "p-run" });
      expect(submitted()).toEqual(["p-call", "p-run"]);
    });

    it("treats an empty per-call projectId as unset", async () => {
      const client = new Comfy({ projectId: "p-default" });
      await client.submit(client.workflows.fromJson({ "1": {} }), { projectId: "" });
      expect(submitted()).toEqual(["p-default"]);
    });

    it("uploads a submit's assets into the submit's project", async () => {
      const client = new Comfy();
      const wf = client.workflows.fromJson({ "1": { inputs: {} } });
      wf.setInput("1", "image", client.assets.fromBytes(new Uint8Array([1, 2, 3])));
      await client.submit(wf, { projectId: "p-call" });
      const seen = server.state.projectIdHeaders.map((r) => `${r.method} ${r.path} ${r.value}`);
      expect(seen[0]).toMatch(/^HEAD \/api\/v2\/assets\/by-hash\/.+ p-call$/);
      expect(seen.slice(1)).toEqual(["POST /api/v2/assets p-call", "POST /api/v2/jobs p-call"]);
    });

    it("sends a handle's own projectId on the from-hash path", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const asset = client.assets.fromBytes(new Uint8Array([4, 5, 6]), { projectId: "p-asset" });
      server.state.knownHashes.add(await asset.hash());
      await asset.commit();
      expect(server.state.projectIdHeaders.map((r) => [r.method, r.value])).toEqual([
        ["HEAD", "p-asset"],
        ["POST", "p-asset"],
      ]);
      expect(server.state.projectIdHeaders[1].path).toBe("/api/v2/assets/from-hash");
    });

    it("sends nothing when no project is set anywhere, and the request is unchanged", async () => {
      const seen: [string, string][][] = [];
      const recording: typeof fetch = (input, init) => {
        seen.push([...new Headers(init?.headers).entries()]);
        return fetch(input, init);
      };
      for (const projectId of [undefined, ""]) {
        const client = new Comfy({ fetch: recording, projectId });
        await client.submit(client.workflows.fromJson({ "1": {} }), { idempotencyKey: "same" });
        server.state.idempotency.clear();
      }
      expect(seen).toHaveLength(2);
      expect(seen[0]).toEqual(seen[1]);
      expect(seen[0].map(([name]) => name)).not.toContain(PROJECT_ID_HEADER.toLowerCase());
      expect(submitted()).toEqual([null, null]);
    });

    it("never sends the project id to another origin", async () => {
      const other = new StubServer();
      await other.start();
      try {
        const low = new ComfyLow(server.baseUrl, "k", { projectId: "p-default" });
        await low.getJob(`${other.baseUrl}/api/v2/jobs/job_01`);
        expect(other.state.lastProjectIdHeader).toBeNull();
        expect(other.state.lastAuthorizationHeader).toBeNull();
        await low.getJob("job_01");
        expect(server.state.lastProjectIdHeader).toBe("p-default");
        expect(server.state.lastAuthorizationHeader).toBe("Bearer k");
      } finally {
        await other.stop();
      }
    });

    it.each([
      ["too long", "p".repeat(129)],
      ["a space", "p 1"],
      ["a newline", "p\n1"],
      ["non-ASCII", "p-é"],
    ])("rejects an id with %s locally, before any request", async (_label, bad) => {
      expect(() => new Comfy({ projectId: bad })).toThrow(TypeError);
      const client = new Comfy();
      await expect(
        client.submit(client.workflows.fromJson({ "1": {} }), { projectId: bad }),
      ).rejects.toThrow(TypeError);
      expect(() => client.assets.fromBytes(new Uint8Array([1]), { projectId: bad })).toThrow(
        TypeError,
      );
      await expect(client.projects.get(bad)).rejects.toThrow(TypeError);
      expect(server.state.projectIdHeaders).toEqual([]);
    });

    it("accepts a 128-character id", () => {
      expect(() => new Comfy({ projectId: "p".repeat(128) })).not.toThrow();
    });
  });

  describe("client.projects", () => {
    it("list() returns projects, quota and unknown fields", async () => {
      const page = await new Comfy().projects.list();
      expect(page.projects[0]).toEqual({
        id: "p-1",
        name: "Alpha",
        description: null,
        extra_field: 1,
      });
      expect(page.quota.can_create).toBe(true);
      expect(page.projects_in_use).toBe(1);
      expect(server.state.lastProjectsRequest).toMatchObject({
        method: "GET",
        path: "/api/v2/projects",
      });
    });

    it("create() posts the name and description only when given", async () => {
      const client = new Comfy();
      const created = await client.projects.create({ name: "Beta", description: "d" });
      expect(created).toMatchObject({ id: "p-new", name: "Beta", description: "d" });
      expect(server.state.lastProjectsRequest?.body).toEqual({ name: "Beta", description: "d" });
      await client.projects.create({ name: "Gamma" });
      expect(server.state.lastProjectsRequest?.body).toEqual({ name: "Gamma" });
    });

    it("get() escapes the id into the path", async () => {
      const project = await new Comfy().projects.get("p-a/b");
      expect(project.id).toBe("p-a/b");
      expect(server.state.lastProjectsRequest?.path).toBe("/api/v2/projects/p-a%2Fb");
    });

    it("listMembers() returns members with unknown fields kept", async () => {
      const list = await new Comfy().projects.listMembers("p-1");
      expect(list.members).toEqual([
        { user_id: "u-1", role: "project_admin", email: "a@example.invalid" },
      ]);
      expect(server.state.lastProjectsRequest?.path).toBe("/api/v2/projects/p-1/members");
    });

    it("setMember() PUTs the role, accepting any role string", async () => {
      const member = await new Comfy().projects.setMember("p-1", "u/2", "future_role");
      expect(member).toEqual({ user_id: "u/2", role: "future_role" });
      expect(server.state.lastProjectsRequest).toEqual({
        method: "PUT",
        path: "/api/v2/projects/p-1/members/u%2F2",
        body: { role: "future_role" },
      });
    });

    it("removeMember() DELETEs the member", async () => {
      await expect(new Comfy().projects.removeMember("p-1", "u-2")).resolves.toBeUndefined();
      expect(server.state.lastProjectsRequest).toMatchObject({
        method: "DELETE",
        path: "/api/v2/projects/p-1/members/u-2",
      });
    });

    it("rejects an empty project or user id locally", async () => {
      const client = new Comfy();
      await expect(client.projects.get("")).rejects.toThrow(TypeError);
      await expect(client.projects.removeMember("p-1", "")).rejects.toThrow(TypeError);
      await expect(client.projects.setMember("p-1", "u-1", "")).rejects.toThrow(TypeError);
      expect(server.state.lastProjectsRequest).toBeNull();
    });
  });

  describe("error mapping", () => {
    it("projects_not_available raises Forbidden with a clear message", async () => {
      server.state.projectsError = {
        status: 403,
        code: "projects_not_available",
        message: "nope",
      };
      const err = await new Comfy().projects.list().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Forbidden);
      expect(err).toMatchObject({
        code: "projects_not_available",
        httpStatus: 403,
        message: "Projects is not enabled for this workspace",
      });
    });

    it.each([
      [403, "permission_denied", Forbidden],
      [403, "project_frozen", Forbidden],
      [404, "not_found", NotFound],
      [409, "project_name_taken", ComfyError],
      [409, "project_limit_reached", ComfyError],
      [422, "not_workspace_member", ComfyError],
      [400, "project_id_invalid", ComfyError],
    ] as const)("%i %s raises %O", async (status, code, cls) => {
      server.state.projectsError = { status, code, message: `server says ${code}` };
      const err = await new Comfy().projects.get("p-1").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(cls);
      expect(err).toMatchObject({ code, httpStatus: status, message: `server says ${code}` });
    });
  });
});
