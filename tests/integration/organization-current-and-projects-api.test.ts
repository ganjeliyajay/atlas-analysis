import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Pool } from "pg";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  userId: null as string | null,
  organizationId: null as string | null,
  role: "owner" as string,
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(
    (handler: (request: unknown, context: unknown) => unknown) => handler,
  ),
}));

vi.mock("@/lib/organization", () => ({
  getCurrentOrganization: vi.fn(async () => {
    if (!mocks.organizationId) return null;

    return {
      id: mocks.organizationId,
      name: "Org Current Integration Org",
      slug: "org-current-integration-org",
      role: mocks.role,
    };
  }),
  getActiveOrganizationForUser: vi.fn(async () => {
    if (!mocks.organizationId) return null;

    return {
      id: mocks.organizationId,
      organizationId: mocks.organizationId,
      name: "Org Current Integration Org",
      slug: "org-current-integration-org",
      role: mocks.role,
    };
  }),
}));

import {
  GET as getCurrentOrg,
  PATCH as patchCurrentOrg,
} from "@/app/api/organization/current/route";
import {
  POST as createProject,
  PATCH as updateProject,
} from "@/app/api/projects/route";
import { prisma } from "@/lib/prisma";

const migrationUrl = process.env.DATABASE_URL_MIGRATION;

if (!migrationUrl) {
  throw new Error("DATABASE_URL_MIGRATION is not set");
}

const pool = new Pool({
  connectionString: migrationUrl,
  max: 1,
});

type Fixture = {
  ownerId: string;
  adminId: string;
  viewerId: string;
  otherOwnerId: string;
  organizationId: string;
  otherOrganizationId: string;
  projectId: string;
};

let fixture: Fixture;

async function createFixture(): Promise<Fixture> {
  const data: Fixture = {
    ownerId: randomUUID(),
    adminId: randomUUID(),
    viewerId: randomUUID(),
    otherOwnerId: randomUUID(),
    organizationId: randomUUID(),
    otherOrganizationId: randomUUID(),
    projectId: randomUUID(),
  };

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const users = [
      [data.ownerId, "Org Owner", `owner-${data.ownerId}@test.local`],
      [data.adminId, "Org Admin", `admin-${data.adminId}@test.local`],
      [data.viewerId, "Org Viewer", `viewer-${data.viewerId}@test.local`],
      [data.otherOwnerId, "Other Owner", `other-${data.otherOwnerId}@test.local`],
    ];

    for (const [id, name, email] of users) {
      await client.query(
        `INSERT INTO "User" ("id", "name", "email", "password")
         VALUES ($1, $2, $3, $4)`,
        [id, name, email, "integration-test-password"],
      );
    }

    await client.query(
      `INSERT INTO "Organization" ("id", "name", "slug", "timezone", "ownerId", "updatedAt")
       VALUES
        ($1, $2, $3, 'UTC', $4, NOW()),
        ($5, $6, $7, 'UTC', $8, NOW())`,
      [
        data.organizationId,
        "Org Current Integration Org",
        `org-current-${data.organizationId}`,
        data.ownerId,
        data.otherOrganizationId,
        "Foreign Tenant Org",
        `foreign-tenant-${data.otherOrganizationId}`,
        data.otherOwnerId,
      ],
    );

    await client.query(
      `INSERT INTO "OrganizationMember" ("id", "userId", "organizationId", "role")
       VALUES
        ($1, $2, $3, 'owner'),
        ($4, $5, $3, 'admin'),
        ($6, $7, $3, 'viewer'),
        ($8, $9, $10, 'owner')`,
      [
        randomUUID(),
        data.ownerId,
        data.organizationId,
        randomUUID(),
        data.adminId,
        randomUUID(),
        data.viewerId,
        randomUUID(),
        data.otherOwnerId,
        data.otherOrganizationId,
      ],
    );

    await client.query(
      `INSERT INTO "Project" ("id", "name", "slug", "organizationId", "updatedAt")
       VALUES ($1, $2, $3, $4, NOW())`,
      [data.projectId, "Existing Project", `existing-${data.projectId}`, data.organizationId],
    );

    await client.query("COMMIT");
    return data;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function cleanupFixture() {
  if (!fixture) return;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM "Organization" WHERE "id" = ANY($1::text[])`,
      [[fixture.organizationId, fixture.otherOrganizationId]],
    );
    await client.query(
      `DELETE FROM "User" WHERE "id" = ANY($1::text[])`,
      [[fixture.ownerId, fixture.adminId, fixture.viewerId, fixture.otherOwnerId]],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function makeRequest(
  url: string,
  method: string,
  userId: string | null,
  body?: unknown,
): NextRequest {
  const req = new Request(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }) as unknown as NextRequest & { auth?: { user: { id: string } } };

  if (userId) {
    req.auth = { user: { id: userId } };
  }

  return req;
}

describe("Organization current API and Project websiteUrl security integration", () => {
  beforeAll(async () => {
    fixture = await createFixture();
  });

  afterAll(async () => {
    await cleanupFixture();
    await prisma.$disconnect();
    await pool.end();
  });

  beforeEach(() => {
    mocks.userId = fixture.ownerId;
    mocks.organizationId = fixture.organizationId;
    mocks.role = "owner";
  });

  afterEach(() => {
    mocks.userId = null;
    mocks.organizationId = null;
  });

  it("GET /api/organization/current returns tenant-scoped organization metadata and members only", async () => {
    const req = makeRequest(
      "http://localhost/api/organization/current",
      "GET",
      fixture.ownerId,
    );
    const res = await getCurrentOrg(req, { params: Promise.resolve({}) });
    if (!res) throw new Error("Expected Response from GET /api/organization/current");

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.organization).toMatchObject({
      id: fixture.organizationId,
      name: "Org Current Integration Org",
      timezone: "UTC",
      role: "owner",
    });
    expect(typeof body.organization.eventQuota).toBe("number");

    const memberIds = body.organization.members.map((m: { userId: string }) => m.userId);
    expect(memberIds).toContain(fixture.ownerId);
    expect(memberIds).toContain(fixture.adminId);
    expect(memberIds).toContain(fixture.viewerId);
    expect(memberIds).not.toContain(fixture.otherOwnerId);
  });

  it("PATCH /api/organization/current rejects unauthenticated, viewer, admin, and invalid payloads", async () => {
    const unauthRes = await patchCurrentOrg(
      makeRequest("http://localhost/api/organization/current", "PATCH", null, {
        name: "Renamed",
      }),
      { params: Promise.resolve({}) },
    );
    if (!unauthRes) throw new Error("Expected Response");
    expect(unauthRes.status).toBe(401);

    mocks.role = "viewer";
    const viewerRes = await patchCurrentOrg(
      makeRequest("http://localhost/api/organization/current", "PATCH", fixture.viewerId, {
        name: "Viewer Rename",
      }),
      { params: Promise.resolve({}) },
    );
    if (!viewerRes) throw new Error("Expected Response");
    expect(viewerRes.status).toBe(403);

    mocks.role = "admin";
    const adminRes = await patchCurrentOrg(
      makeRequest("http://localhost/api/organization/current", "PATCH", fixture.adminId, {
        name: "Admin Rename",
      }),
      { params: Promise.resolve({}) },
    );
    if (!adminRes) throw new Error("Expected Response");
    expect(adminRes.status).toBe(403);

    mocks.role = "owner";
    const badTzRes = await patchCurrentOrg(
      makeRequest("http://localhost/api/organization/current", "PATCH", fixture.ownerId, {
        timezone: "Mars/Olympus_Mons",
      }),
      { params: Promise.resolve({}) },
    );
    if (!badTzRes) throw new Error("Expected Response");
    expect(badTzRes.status).toBe(400);
  });

  it("PATCH /api/organization/current updates name & timezone and writes an audit log for owner", async () => {
    const res = await patchCurrentOrg(
      makeRequest("http://localhost/api/organization/current", "PATCH", fixture.ownerId, {
        name: "Updated ATLAS Org",
        timezone: "Asia/Kolkata",
      }),
      { params: Promise.resolve({}) },
    );
    if (!res) throw new Error("Expected Response");

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.organization).toMatchObject({
      id: fixture.organizationId,
      name: "Updated ATLAS Org",
      timezone: "Asia/Kolkata",
    });

    const client = await pool.connect();
    try {
      const orgRow = await client.query(
        `SELECT "name", "timezone" FROM "Organization" WHERE "id" = $1`,
        [fixture.organizationId],
      );
      expect(orgRow.rows[0]).toEqual({
        name: "Updated ATLAS Org",
        timezone: "Asia/Kolkata",
      });

      const auditRow = await client.query(
        `SELECT "action", "actorId" FROM "audit_logs"
         WHERE "targetType" = 'organization' AND "targetId" = $1 AND "action" = 'organization:update'`,
        [fixture.organizationId],
      );
      expect(auditRow.rows.length).toBeGreaterThanOrEqual(1);
      expect(auditRow.rows[0]?.actorId).toBe(fixture.ownerId);
    } finally {
      client.release();
    }
  });

  it("POST and PATCH /api/projects reject non-http(s) websiteUrl schemes such as javascript: and data:", async () => {
    for (const unsafeUrl of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/file",
    ]) {
      const postRes = await createProject(
        makeRequest("http://localhost/api/projects", "POST", fixture.ownerId, {
          name: "Unsafe Project",
          websiteUrl: unsafeUrl,
        }),
        { params: Promise.resolve({}) },
      );
      if (!postRes) throw new Error("Expected Response");
      expect(postRes.status).toBe(400);

      const patchRes = await updateProject(
        makeRequest("http://localhost/api/projects", "PATCH", fixture.ownerId, {
          projectId: fixture.projectId,
          websiteUrl: unsafeUrl,
        }),
        { params: Promise.resolve({}) },
      );
      if (!patchRes) throw new Error("Expected Response");
      expect(patchRes.status).toBe(400);
    }

    const safePatchRes = await updateProject(
      makeRequest("http://localhost/api/projects", "PATCH", fixture.ownerId, {
        projectId: fixture.projectId,
        websiteUrl: "https://analytics.example.com",
      }),
      { params: Promise.resolve({}) },
    );
    if (!safePatchRes) throw new Error("Expected Response");
    expect(safePatchRes.status).toBe(200);
  });
});
