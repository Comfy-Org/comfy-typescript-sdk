import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StubServer } from "../../test/support/stub-server.js";
import { ComfyLow } from "../low/index.js";
import { PROJECT_ID_HEADER } from "../low/projectId.js";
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
      // With a project, from-hash replaces HEAD; its blob_not_found means "upload".
      expect(seen).toEqual([
        "POST /api/v2/assets/from-hash p-call",
        "POST /api/v2/assets p-call",
        "POST /api/v2/jobs p-call",
      ]);
      expect(server.state.headCount).toBe(0);
    });

    it("keeps the HEAD probe when no project is in effect", async () => {
      const client = new Comfy();
      await client.assets.fromBytes(new Uint8Array([1, 2, 3])).commit();
      expect(server.state.headCount).toBe(1);
      expect(server.state.fromHashCount).toBe(0);
      expect(server.state.uploadCount).toBe(1);
    });

    it("surfaces a from-hash refusal with its code instead of uploading", async () => {
      server.state.fromHashError = { status: 403, code: "permission_denied", message: "no" };
      const client = new Comfy({ projectId: "p-default" });
      const err = await client.assets
        .fromBytes(new Uint8Array([1]))
        .commit()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Forbidden);
      expect(err).toMatchObject({ code: "permission_denied", httpStatus: 403 });
      expect(server.state.uploadCount).toBe(0);
    });

    it("uploads a handle from another client into the submitting client's default", async () => {
      const a = new Comfy({ projectId: "p-a" });
      const b = new Comfy({ projectId: "p-b" });
      const wf = b.workflows.fromJson({ "1": { inputs: {} } });
      wf.setInput("1", "image", a.assets.fromBytes(new Uint8Array([9])));
      await b.submit(wf);
      expect(server.state.projectIdHeaders.map((r) => `${r.method} ${r.path} ${r.value}`)).toEqual([
        "POST /api/v2/assets/from-hash p-b",
        "POST /api/v2/assets p-b",
        "POST /api/v2/jobs p-b",
      ]);
    });

    it("uploads a handle from a client with a default into a submit that has none", async () => {
      const a = new Comfy({ projectId: "p-a" });
      const b = new Comfy();
      const wf = b.workflows.fromJson({ "1": { inputs: {} } });
      wf.setInput("1", "image", a.assets.fromBytes(new Uint8Array([10])));
      await b.submit(wf);
      expect(server.state.projectIdHeaders.map((r) => `${r.method} ${r.path} ${r.value}`)).toEqual([
        expect.stringMatching(/^HEAD \/api\/v2\/assets\/by-hash\/.+ null$/),
        "POST /api/v2/assets null",
        "POST /api/v2/jobs null",
      ]);
    });

    it("commits a fresh handle into its own client's default", async () => {
      const a = new Comfy({ projectId: "p-a" });
      await a.assets.fromBytes(new Uint8Array([11])).commit();
      expect(server.state.projectIdHeaders.map((r) => `${r.path} ${r.value}`)).toEqual([
        "/api/v2/assets/from-hash p-a",
        "/api/v2/assets p-a",
      ]);
    });

    it("uploads a handle shared by concurrent submits once", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const asset = client.assets.fromBytes(new Uint8Array([5, 5]));
      const wf = () => {
        const w = client.workflows.fromJson({ "1": { inputs: {} } });
        w.setInput("1", "image", asset);
        return w;
      };
      await Promise.all([client.submit(wf()), client.submit(wf())]);
      expect(server.state.uploadCount).toBe(1);
      expect(submitted()).toEqual(["p-default", "p-default"]);
    });

    it("refuses to upload into another project after a failed upload", async () => {
      const client = new Comfy();
      const asset = client.assets.fromBytes(new Uint8Array([6]));
      server.state.rejectHashMismatch = true;
      await expect(asset.asReference(undefined, { projectId: "p-a" })).rejects.toThrow();
      server.state.rejectHashMismatch = false;
      const err = await asset.asReference(undefined, { projectId: "p-b" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ComfyError);
      expect(err).toMatchObject({ code: "asset_project_mismatch" });
      expect(server.state.uploadCount).toBe(1);
      await expect(asset.asReference(undefined, { projectId: "p-a" })).resolves.toBeDefined();
      expect(server.state.uploadCount).toBe(2);
      expect(server.state.projectIdHeaders.map((r) => `${r.path} ${r.value}`)).toEqual([
        "/api/v2/assets/from-hash p-a",
        "/api/v2/assets p-a",
        "/api/v2/assets/from-hash p-a",
        "/api/v2/assets p-a",
      ]);
    });

    it("does not pin the handle when only the dedup check was refused", async () => {
      const client = new Comfy();
      const asset = client.assets.fromBytes(new Uint8Array([8]));
      server.state.fromHashError = { status: 403, code: "permission_denied", message: "no" };
      await expect(asset.asReference(undefined, { projectId: "p-a" })).rejects.toThrow(Forbidden);
      server.state.fromHashError = null;
      await expect(asset.asReference(undefined, { projectId: "p-b" })).resolves.toBeDefined();
      expect(server.state.uploadCount).toBe(1);
      expect(server.state.projectIdHeaders.at(-1)).toMatchObject({
        path: "/api/v2/assets",
        value: "p-b",
      });
    });

    it("does not share an in-flight commit with a submit into another project", async () => {
      const client = new Comfy();
      const asset = client.assets.fromBytes(new Uint8Array([12]));
      server.state.rejectHashMismatch = true;
      const [a, b] = await Promise.allSettled([
        asset.asReference(undefined, { projectId: "p-a" }),
        asset.asReference(undefined, { projectId: "p-b" }),
      ]);
      expect(a).toMatchObject({ status: "rejected", reason: { code: "hash_mismatch" } });
      // B waited for A to settle; the handle now belongs to p-a.
      expect(b).toMatchObject({ status: "rejected", reason: { code: "asset_project_mismatch" } });
      expect(server.state.projectIdHeaders.map((r) => `${r.path} ${r.value}`)).toEqual([
        "/api/v2/assets/from-hash p-a",
        "/api/v2/assets p-a",
      ]);
    });

    it("lets one caller of a shared commit abort without cancelling the other", async () => {
      let releaseUpload!: () => void;
      const gate = new Promise<void>((resolve) => (releaseUpload = resolve));
      const gated: typeof fetch = async (input, init) => {
        if (init?.method === "POST" && String(input).endsWith("/api/v2/assets")) await gate;
        return fetch(input, init);
      };
      const client = new Comfy({ fetch: gated, projectId: "p-a" });
      const asset = client.assets.fromBytes(new Uint8Array([13]));
      const first = new AbortController();
      const one = asset.commit(first.signal);
      const two = asset.commit();
      await vi.waitFor(() => expect(server.state.fromHashCount).toBe(1));
      first.abort();
      await expect(one).rejects.toMatchObject({ name: "AbortError" });
      releaseUpload();
      await expect(two).resolves.toBe("asset_uploaded_01");
      expect(server.state.uploadCount).toBe(1);
    });

    it("does not pin the handle when the source fails to open", async () => {
      const dir = await mkdtemp(join(tmpdir(), "comfy-sdk-"));
      try {
        const path = join(dir, "photo.png");
        await writeFile(path, new Uint8Array([14]));
        const client = new Comfy();
        const asset = client.assets.fromFile(path);
        await asset.hash();
        await unlink(path);
        await expect(asset.asReference(undefined, { projectId: "p-a" })).rejects.toThrow();
        await writeFile(path, new Uint8Array([14]));
        await expect(asset.asReference(undefined, { projectId: "p-b" })).resolves.toBeDefined();
        expect(server.state.projectIdHeaders.map((r) => `${r.path} ${r.value}`)).toEqual([
          "/api/v2/assets/from-hash p-a",
          "/api/v2/assets/from-hash p-b",
          "/api/v2/assets p-b",
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("refuses a handle committed into another project, even concurrently", async () => {
      const client = new Comfy();
      const asset = client.assets.fromBytes(new Uint8Array([15]));
      const [a, b] = await Promise.allSettled([
        asset.asReference(undefined, { projectId: "p-a" }),
        asset.asReference(undefined, { projectId: "p-b" }),
      ]);
      expect(a.status).toBe("fulfilled");
      expect(b).toMatchObject({ status: "rejected", reason: { code: "asset_project_mismatch" } });
      await expect(asset.asReference(undefined, { projectId: null })).rejects.toMatchObject({
        code: "asset_project_mismatch",
      });
      expect(server.state.uploadCount).toBe(1);
      expect(server.state.projectIdHeaders.map((r) => r.value)).toEqual(["p-a", "p-a"]);
    });

    it("lets plain reads of a committed handle through in any project", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const asset = client.assets.fromBytes(new Uint8Array([16]));
      const id = await asset.commit();
      const other = new Comfy({ projectId: "p-other" });
      const wf = other.workflows.fromJson({ "1": { inputs: {} } });
      wf.setInput("1", "image", asset);
      await expect(other.submit(wf)).rejects.toMatchObject({ code: "asset_project_mismatch" });
      await expect(asset.commit()).resolves.toBe(id);
      await expect(asset.asReference()).resolves.toMatchObject({});
      await expect(asset.getDownloadUrl()).resolves.toBeDefined();
      expect(server.state.uploadCount).toBe(1);
    });

    it("starts a fresh commit instead of joining one every caller abandoned", async () => {
      let releaseUpload!: () => void;
      const gate = new Promise<void>((resolve) => (releaseUpload = resolve));
      const gated: typeof fetch = async (input, init) => {
        if (init?.method === "POST" && String(input).endsWith("/api/v2/assets")) {
          await gate;
          init.signal?.throwIfAborted();
        }
        return fetch(input, init);
      };
      const client = new Comfy({ fetch: gated, projectId: "p-a" });
      const asset = client.assets.fromBytes(new Uint8Array([17]));
      const first = new AbortController();
      const one = asset.commit(first.signal);
      await vi.waitFor(() => expect(server.state.fromHashCount).toBe(1));
      first.abort();
      await expect(one).rejects.toMatchObject({ name: "AbortError" });
      const two = asset.commit();
      releaseUpload();
      await expect(two).resolves.toBe("asset_uploaded_01");
      expect(server.state.fromHashCount).toBe(2);
      expect(server.state.uploadCount).toBe(1);
    });

    it("uploads when HEAD finds the bytes but from-hash no longer does", async () => {
      const client = new Comfy();
      const asset = client.assets.fromBytes(new Uint8Array([18]));
      server.state.knownHashes.add(await asset.hash());
      server.state.fromHashError = { status: 404, code: "blob_not_found", message: "gone" };
      await expect(asset.commit()).resolves.toBe("asset_uploaded_01");
      expect(server.state.headCount).toBe(1);
      expect(server.state.uploadCount).toBe(1);
    });

    it("refuses a redirect on a project-scoped call instead of following it", async () => {
      const other = new StubServer();
      await other.start();
      try {
        server.state.jobsRedirectTo = `${other.baseUrl}/api/v2/jobs`;
        const client = new Comfy({ projectId: "p-default" });
        await expect(client.submit(client.workflows.fromJson({ "1": {} }))).rejects.toThrow();
        expect(other.state.projectIdHeaders).toEqual([]);
      } finally {
        await other.stop();
      }
    });

    it("sends a handle's own projectId on the from-hash path", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const asset = client.assets.fromBytes(new Uint8Array([4, 5, 6]), { projectId: "p-asset" });
      server.state.knownHashes.add(await asset.hash());
      await asset.commit();
      expect(server.state.projectIdHeaders).toEqual([
        { method: "POST", path: "/api/v2/assets/from-hash", value: "p-asset" },
      ]);
    });

    it("refuses a handle whose own projectId differs from the job's project", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const asset = client.assets.fromBytes(new Uint8Array([7]), { projectId: "p-asset" });
      const wf = client.workflows.fromJson({ "1": { inputs: {} } });
      wf.setInput("1", "image", asset);
      await expect(client.submit(wf, { projectId: "p-call" })).rejects.toMatchObject({
        code: "asset_project_mismatch",
      });
      await expect(client.submit(wf)).rejects.toMatchObject({ code: "asset_project_mismatch" });
      expect(server.state.projectIdHeaders).toEqual([]);
      // Committed through its own project, it is still refused in another job.
      await asset.commit();
      await expect(client.submit(wf, { projectId: "p-call" })).rejects.toMatchObject({
        code: "asset_project_mismatch",
      });
      await client.submit(wf, { projectId: "p-asset" });
      expect(server.state.projectIdHeaders.map((r) => `${r.path} ${r.value}`)).toEqual([
        "/api/v2/assets/from-hash p-asset",
        "/api/v2/assets p-asset",
        "/api/v2/jobs p-asset",
      ]);
    });

    it("checks every handle before committing any", async () => {
      const client = new Comfy();
      const fresh = client.assets.fromBytes(new Uint8Array([19]));
      const owned = client.assets.fromBytes(new Uint8Array([20]), { projectId: "p-x" });
      const bound = client.assets.fromBytes(new Uint8Array([21]));
      await bound.asReference(undefined, { projectId: "p-y" });
      server.state.projectIdHeaders.length = 0;
      for (const other of [owned, bound]) {
        const wf = client.workflows.fromJson({ "1": { inputs: {} }, "2": { inputs: {} } });
        wf.setInput("1", "image", fresh);
        wf.setInput("2", "image", other);
        await expect(client.submit(wf, { projectId: "p-call" })).rejects.toMatchObject({
          code: "asset_project_mismatch",
        });
      }
      expect(server.state.projectIdHeaders).toEqual([]);
      expect(fresh.id).toBeUndefined();
      // `fresh` was left unbound, so it can still go into another project.
      await fresh.asReference(undefined, { projectId: "p-other" });
      expect(server.state.projectIdHeaders.map((r) => r.value)).toEqual(["p-other", "p-other"]);
    });

    it("sends no project header on job reads, output downloads or asset reads", async () => {
      const client = new Comfy({ projectId: "p-default" });
      const job = await client.run(client.workflows.fromJson({ "1": {} }));
      await client.jobs.get(job.id);
      await job.outputs[0].toBytes();
      await client.assets.get("asset_01");
      await new ComfyLow(server.baseUrl, "k", { projectId: "p-default" }).getAssetContent("a1");
      const reads = server.state.projectIdHeaders.filter((r) => r.method === "GET");
      expect(reads.map((r) => r.path)).toEqual(
        expect.arrayContaining([
          `/api/v2/jobs/${job.id}`,
          "/api/v2/assets/asset_01",
          "/api/v2/assets/a1/content",
        ]),
      );
      expect(
        reads.some((r) => r.path.endsWith("/content") && r.path !== "/api/v2/assets/a1/content"),
      ).toBe(true);
      expect(reads.map((r) => r.value)).toEqual(reads.map(() => null));
    });

    it("does not carry the project header across a download redirect", async () => {
      const storage = new StubServer();
      await storage.start();
      try {
        server.state.contentRedirectOrigin = storage.baseUrl;
        const low = new ComfyLow(server.baseUrl, "k", { projectId: "p-default" });
        const response = await low.getAssetContent("a1");
        await response.arrayBuffer();
        expect(storage.state.projectIdHeaders).toEqual([
          { method: "GET", path: "/api/v2/assets/a1/content", value: null },
        ]);
        expect(storage.state.lastAuthorizationHeader).toBeNull();
      } finally {
        await storage.stop();
      }
    });

    it("sends no project header on the projects calls", async () => {
      const client = new Comfy({ projectId: "p-default" });
      await client.projects.list();
      await client.projects.create({ name: "n" });
      await client.projects.get("p-1");
      await client.projects.listMembers("p-1");
      await client.projects.setMember("p-1", "u-1", "editor");
      await client.projects.removeMember("p-1", "u-1");
      expect(server.state.projectIdHeaders).toHaveLength(6);
      expect(server.state.projectIdHeaders.every((r) => r.value === null)).toBe(true);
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
        await low.postJobs({ "1": {} });
        expect(server.state.lastProjectIdHeader).toBe("p-default");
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

    it("keeps a project id of `api` under the API prefix", async () => {
      const client = new Comfy();
      await client.projects.listMembers("api");
      expect(server.state.lastProjectsRequest?.path).toBe("/api/v2/projects/api/members");
      await client.projects.setMember("api", "u", "viewer");
      expect(server.state.lastProjectsRequest).toMatchObject({
        method: "PUT",
        path: "/api/v2/projects/api/members/u",
      });
      expect(server.state.lastAuthorizationHeader).toBe("Bearer k");
    });

    it("removeMember() DELETEs the member", async () => {
      await expect(new Comfy().projects.removeMember("p-1", "u-2")).resolves.toBeUndefined();
      expect(server.state.lastProjectsRequest).toMatchObject({
        method: "DELETE",
        path: "/api/v2/projects/p-1/members/u-2",
      });
    });

    it.each([".", ".."])("rejects %j as a project or user id path segment", async (dot) => {
      const client = new Comfy();
      await expect(client.projects.get(dot)).rejects.toThrow(TypeError);
      await expect(client.projects.listMembers(dot)).rejects.toThrow(TypeError);
      await expect(client.projects.setMember(dot, "u-1", "editor")).rejects.toThrow(TypeError);
      await expect(client.projects.setMember("p-1", dot, "editor")).rejects.toThrow(TypeError);
      await expect(client.projects.removeMember(dot, "u-1")).rejects.toThrow(TypeError);
      await expect(client.projects.removeMember("p-1", dot)).rejects.toThrow(TypeError);
      expect(server.state.lastProjectsRequest).toBeNull();
    });

    it("removeMember() accepts a 200 as well as a 204", async () => {
      const ok200: typeof fetch = async () => new Response(null, { status: 200 });
      const low = new ComfyLow(server.baseUrl, "k", { fetch: ok200 });
      await expect(low.removeProjectMember("p-1", "u-1")).resolves.toBeUndefined();
    });

    it("rejects an empty project or user id locally", async () => {
      const client = new Comfy();
      await expect(client.projects.get("")).rejects.toThrow(TypeError);
      await expect(client.projects.removeMember("p-1", "")).rejects.toThrow(TypeError);
      await expect(client.projects.setMember("p-1", "u-1", "")).rejects.toMatchObject({
        code: "role_invalid",
      });
      await expect(client.projects.create({ name: "" })).rejects.toMatchObject({
        code: "project_name_invalid",
      });
      expect(server.state.lastProjectsRequest).toBeNull();
    });
  });

  describe("error mapping", () => {
    it.each([
      ["the server's message", "Projects are off here", "Projects are off here"],
      ["a clear default for an empty message", "", "Projects is not enabled for this workspace"],
    ])("projects_not_available raises Forbidden with %s", async (_label, sent, expected) => {
      server.state.projectsError = { status: 403, code: "projects_not_available", message: sent };
      const err = await new Comfy().projects.list().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Forbidden);
      expect(err).toMatchObject({
        code: "projects_not_available",
        httpStatus: 403,
        message: expected,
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
