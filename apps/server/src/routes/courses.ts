import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ArchitectConfigSchema,
  NO_EFFORT_MODELS,
  toPublicNode,
  type ArchitectConfig,
  type Course,
  type CourseDetail,
  type CourseListItem,
  type CourseNode,
  type ReferenceItem,
} from "@socrat/shared";
import {
  courseCostUsd,
  courseDir,
  deleteCourse,
  listCourseIds,
  listNodes,
  newId,
  nowIso,
  readCourse,
  referenceDir,
  updateCourse,
  updateJobs,
  wipeCourseContent,
  writeCourse,
} from "../courseStore.js";
import { computeCourseCostBreakdown } from "../costs.js";
import {
  cancelCourseJobs,
  enqueueGenerateCourse,
  getJobProgress,
} from "../jobs.js";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

function referenceType(
  filename: string,
  mimetype: string,
): ReferenceItem["type"] {
  const ext = path.extname(filename).toLowerCase();
  if (mimetype === "application/pdf" || ext === ".pdf") return "pdf";
  if (mimetype.startsWith("image/") || IMAGE_EXTS.has(ext)) return "image";
  return "text";
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^\w.-]+/g, "_");
  return base === "" || base === "." || base === ".." ? "upload" : base;
}

/**
 * Parse a client-supplied architect config (JSON value), normalizing effort
 * to null for models that reject it. Returns an error string on bad input.
 */
function parseArchitectConfig(
  value: unknown,
): { config: ArchitectConfig } | { error: string } {
  const parsed = ArchitectConfigSchema.safeParse(value);
  if (!parsed.success) {
    return { error: z.prettifyError(parsed.error) };
  }
  return {
    config: NO_EFFORT_MODELS.includes(parsed.data.model)
      ? { ...parsed.data, effort: null }
      : parsed.data,
  };
}

function byRecommendedOrder(a: CourseNode, b: CourseNode): number {
  const oa = a.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
  const ob = b.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
  if (oa !== ob) return oa - ob;
  return a.createdAt.localeCompare(b.createdAt);
}

export function registerCourseRoutes(app: FastifyInstance): void {
  app.post("/api/courses", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply
        .status(400)
        .send({ ok: false, error: "expected multipart/form-data" });
    }

    const courseId = newId();
    const refDir = referenceDir(courseId);
    const reference: ReferenceItem[] = [];
    const usedNames = new Set<string>();
    let topic = "";
    let urlsRaw: string | null = null;
    let architectConfigRaw: string | null = null;

    const bail = async (error: string) => {
      await rm(courseDir(courseId), { recursive: true, force: true });
      return reply.status(400).send({ ok: false, error });
    };

    for await (const part of request.parts()) {
      if (part.type === "file") {
        let stored = sanitizeFilename(part.filename || "upload");
        if (usedNames.has(stored)) stored = `${newId()}-${stored}`;
        usedNames.add(stored);
        await mkdir(refDir, { recursive: true });
        const dest = path.join(refDir, stored);
        await pipeline(part.file, createWriteStream(dest));
        const { size } = await stat(dest);
        reference.push({
          id: newId(),
          type: referenceType(part.filename || stored, part.mimetype),
          name: part.filename || stored,
          bytes: size,
          storedAs: stored,
        });
      } else if (part.fieldname === "topic") {
        topic = String(part.value).trim();
      } else if (part.fieldname === "urls") {
        urlsRaw = String(part.value);
      } else if (part.fieldname === "architectConfig") {
        architectConfigRaw = String(part.value);
      }
    }

    if (topic === "") {
      return bail('field "topic" is required and must be non-empty');
    }
    if (urlsRaw !== null && urlsRaw.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(urlsRaw);
      } catch {
        parsed = undefined;
      }
      if (
        !Array.isArray(parsed) ||
        !parsed.every((u): u is string => typeof u === "string")
      ) {
        return bail('field "urls" must be a JSON array of strings');
      }
      for (const url of parsed) {
        reference.push({
          id: newId(),
          type: "url",
          name: url,
          bytes: null,
          storedAs: null,
        });
      }
    }

    let architectConfig: ArchitectConfig | null = null;
    if (architectConfigRaw !== null && architectConfigRaw.trim() !== "") {
      let json: unknown;
      try {
        json = JSON.parse(architectConfigRaw);
      } catch {
        return bail('field "architectConfig" must be valid JSON');
      }
      const result = parseArchitectConfig(json);
      if ("error" in result) {
        return bail(`field "architectConfig" is invalid: ${result.error}`);
      }
      architectConfig = result.config;
    }

    const now = nowIso();
    const course: Course = {
      id: courseId,
      topic,
      status: "generating",
      rejectionReason: null,
      architectConfig,
      overview: null,
      edges: [],
      reference,
      createdAt: now,
      updatedAt: now,
    };
    await writeCourse(course);
    await enqueueGenerateCourse(courseId);
    return reply.status(202).send({ ok: true, data: { courseId } });
  });

  app.get("/api/courses", async () => {
    const items: CourseListItem[] = [];
    for (const courseId of await listCourseIds()) {
      const course = await readCourse(courseId);
      if (!course) continue;
      const nodes = await listNodes(courseId);
      items.push({
        id: course.id,
        topic: course.topic,
        status: course.status,
        rejectionReason: course.rejectionReason,
        nodeCount: nodes.length,
        solvedCount: nodes.filter((n) => n.status === "solved").length,
        revealedCount: nodes.filter((n) => n.status === "revealed").length,
        costUsd: await courseCostUsd(courseId),
        createdAt: course.createdAt,
      });
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { ok: true, data: items };
  });

  app.get<{ Params: { courseId: string } }>(
    "/api/courses/:courseId",
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await readCourse(courseId);
      if (!course) {
        return reply.status(404).send({ ok: false, error: "course not found" });
      }
      const nodes = (await listNodes(courseId)).sort(byRecommendedOrder);
      const costBreakdown = await computeCourseCostBreakdown(courseId, nodes);
      const data: CourseDetail = {
        course,
        nodes: nodes.map(toPublicNode),
        costUsd: costBreakdown.totalUsd,
        costBreakdown,
        activeJob: getJobProgress(courseId),
      };
      return { ok: true, data };
    },
  );

  app.post<{
    Params: { courseId: string };
    Body: { architectConfig?: unknown } | null;
  }>("/api/courses/:courseId/retry", async (request, reply) => {
    const { courseId } = request.params;
    const course = await readCourse(courseId);
    if (!course) {
      return reply.status(404).send({ ok: false, error: "course not found" });
    }
    if (
      course.status !== "failed" &&
      course.status !== "rejected" &&
      course.status !== "cancelled"
    ) {
      return reply.status(409).send({
        ok: false,
        error: `course is ${course.status}; retry only applies to failed, rejected, or cancelled courses`,
      });
    }
    // Optional architect override for this (and future) runs; absent = keep
    // the course's stored config.
    let architectConfig = course.architectConfig;
    const raw = request.body?.architectConfig;
    if (raw !== undefined) {
      const result = parseArchitectConfig(raw);
      if ("error" in result) {
        return reply.status(400).send({
          ok: false,
          error: `field "architectConfig" is invalid: ${result.error}`,
        });
      }
      architectConfig = result.config;
    }
    // Claim the retry atomically BEFORE wiping: the status re-check inside
    // the write txn makes concurrent retries (double-click, second tab) lose
    // the claim and 409 instead of enqueueing a duplicate job whose wipe
    // would delete the first run's nodes mid-write.
    let claimed = false;
    await updateCourse(courseId, (c) => {
      if (
        c.status !== "failed" &&
        c.status !== "rejected" &&
        c.status !== "cancelled"
      ) {
        return c;
      }
      claimed = true;
      return {
        ...c,
        status: "generating",
        rejectionReason: null,
        architectConfig,
        overview: null,
      };
    });
    if (!claimed) {
      return reply
        .status(409)
        .send({ ok: false, error: "a retry for this course is already running" });
    }
    await wipeCourseContent(courseId);
    await enqueueGenerateCourse(courseId);
    return reply.status(202).send({ ok: true, data: { courseId } });
  });

  app.post<{
    Params: { courseId: string };
    Body: { nodeId?: string } | null;
  }>("/api/courses/:courseId/cancel", async (request, reply) => {
    const { courseId } = request.params;
    const course = await readCourse(courseId);
    if (!course) {
      return reply.status(404).send({ ok: false, error: "course not found" });
    }
    const nodeId =
      typeof request.body?.nodeId === "string" ? request.body.nodeId : undefined;
    const cancelled = await cancelCourseJobs(courseId, nodeId);
    if (!cancelled) {
      return reply
        .status(409)
        .send({ ok: false, error: "no active job for this course" });
    }
    return reply.status(202).send({ ok: true, data: { courseId } });
  });

  app.delete<{ Params: { courseId: string } }>(
    "/api/courses/:courseId",
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await readCourse(courseId);
      if (!course) {
        return reply.status(404).send({ ok: false, error: "course not found" });
      }
      // Delete implies cancel: kill any queued/running job for this course
      // and wait for it to settle before removing the files it writes to.
      await cancelCourseJobs(courseId);
      await deleteCourse(courseId);
      await updateJobs((jobs) => jobs.filter((j) => j.courseId !== courseId));
      return { ok: true, data: { courseId } };
    },
  );
}
