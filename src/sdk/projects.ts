/**
 * `client.projects` — Comfy Cloud projects and their members.
 *
 * **Preview:** available to workspaces with Projects enabled. Elsewhere every
 * call raises `Forbidden` with code `projects_not_available`.
 */

import type {
  ComfyLow,
  Project,
  ProjectList,
  ProjectMember,
  ProjectMemberList,
} from "../low/index.js";
import { ComfyError, translate } from "./exceptions.js";

export type { Project, ProjectList, ProjectMember, ProjectMemberList };

/** Per-call options every projects method accepts. */
export interface ProjectCallOptions {
  signal?: AbortSignal;
}

/**
 * `client.projects`. Preview — available to workspaces with Projects enabled;
 * elsewhere each method raises `Forbidden` with code
 * `projects_not_available`.
 */
export class Projects {
  private readonly low: ComfyLow;

  constructor(low: ComfyLow) {
    this.low = low;
  }

  /** The projects you can see, with the workspace's project quota. */
  async list(options: ProjectCallOptions = {}): Promise<ProjectList> {
    return translate(() => this.low.listProjects(options));
  }

  /** Create a project. */
  async create(
    project: { name: string; description?: string },
    options: ProjectCallOptions = {},
  ): Promise<Project> {
    if (typeof project.name !== "string" || project.name === "") {
      throw new ComfyError("project name must be a non-empty string", {
        code: "project_name_invalid",
      });
    }
    const body: { name: string; description?: string } = { name: project.name };
    if (project.description !== undefined) body.description = project.description;
    return translate(() => this.low.createProject(body, options));
  }

  /** One project by id. */
  async get(projectId: string, options: ProjectCallOptions = {}): Promise<Project> {
    return translate(() => this.low.getProject(projectId, options));
  }

  /** The project's members. */
  async listMembers(
    projectId: string,
    options: ProjectCallOptions = {},
  ): Promise<ProjectMemberList> {
    return translate(() => this.low.listProjectMembers(projectId, options));
  }

  /** Add `userId` to the project with `role`, or change their role. */
  async setMember(
    projectId: string,
    userId: string,
    role: string,
    options: ProjectCallOptions = {},
  ): Promise<ProjectMember> {
    if (typeof role !== "string" || role === "") {
      throw new ComfyError("role must be a non-empty string", { code: "role_invalid" });
    }
    return translate(() => this.low.setProjectMember(projectId, userId, role, options));
  }

  /** Remove `userId` from the project. */
  async removeMember(
    projectId: string,
    userId: string,
    options: ProjectCallOptions = {},
  ): Promise<void> {
    await translate(() => this.low.removeProjectMember(projectId, userId, options));
  }
}
