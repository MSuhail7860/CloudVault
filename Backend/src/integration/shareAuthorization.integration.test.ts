import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import app from "../app.js";
import { prisma } from "../config/database.js";
import { createAccessToken } from "../utils/jwt.js";
import {
  cleanupTestState,
  createStoredFile,
  createTestUser,
} from "./testHelpers.js";

describe("restricted share authorization over HTTP", () => {
  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterEach(async () => {
    await cleanupTestState();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("limits listing and download to the verified recipient and ignores legacy email-only shares", async () => {
    const owner = await createTestUser();
    const recipient = await createTestUser();
    const wrongRecipient = await createTestUser();
    const file = await createStoredFile(owner.id);
    const verifiedAt = new Date();

    await prisma.user.updateMany({
      where: {
        id: { in: [owner.id, recipient.id, wrongRecipient.id] },
      },
      data: { emailVerifiedAt: verifiedAt },
    });

    const [ownerToken, recipientToken, wrongRecipientToken] =
      await Promise.all([
        createAccessToken(owner.id, 0),
        createAccessToken(recipient.id, 0),
        createAccessToken(wrongRecipient.id, 0),
      ]);

    const created = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + ownerToken)
      .send({ sharedWithEmail: recipient.email, permission: "VIEW" });
    expect(created.status).toBe(201);
    const shareId = created.body.data.id as string;

    await prisma.shareLink.create({
      data: {
        tokenHash: randomUUID(),
        fileId: file.id,
        createdById: owner.id,
        permission: "VIEW",
        sharedWithEmail: recipient.email,
        sharedWithId: null,
      },
    });

    const wrongListing = await request(app)
      .get("/api/v1/shares/with-me")
      .set("Authorization", "Bearer " + wrongRecipientToken);
    expect(wrongListing.status).toBe(200);
    expect(wrongListing.body.data).toEqual([]);

    const wrongDownload = await request(app)
      .get(`/api/v1/shares/with-me/${shareId}/download`)
      .set("Authorization", "Bearer " + wrongRecipientToken);
    expect(wrongDownload.status).toBe(404);

    const recipientListing = await request(app)
      .get("/api/v1/shares/with-me")
      .set("Authorization", "Bearer " + recipientToken);
    expect(recipientListing.status).toBe(200);
    expect(recipientListing.body.data).toHaveLength(1);
    expect(recipientListing.body.data[0].id).toBe(shareId);

    const recipientDownload = await request(app)
      .get(`/api/v1/shares/with-me/${shareId}/download`)
      .set("Authorization", "Bearer " + recipientToken);
    expect(recipientDownload.status).toBe(200);
    expect(recipientDownload.text).toBe("CloudVault integration test object");
  });

  it("enforces EDIT vs VIEW permissions, owner-only restrictions, and public link lifecycle", async () => {
    const owner = await createTestUser();
    const editor = await createTestUser();
    const viewer = await createTestUser();
    const file = await createStoredFile(owner.id);
    const verifiedAt = new Date();

    await prisma.user.updateMany({
      where: { id: { in: [owner.id, editor.id, viewer.id] } },
      data: { emailVerifiedAt: verifiedAt },
    });

    const [ownerToken, editorToken, viewerToken] = await Promise.all([
      createAccessToken(owner.id, 0),
      createAccessToken(editor.id, 0),
      createAccessToken(viewer.id, 0),
    ]);

    const editShareRes = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + ownerToken)
      .send({ sharedWithEmail: editor.email, permission: "EDIT" });
    expect(editShareRes.status).toBe(201);
    const editShareId = editShareRes.body.data.id as string;

    const viewShareRes = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + ownerToken)
      .send({ sharedWithEmail: viewer.email, permission: "VIEW" });
    expect(viewShareRes.status).toBe(201);
    const viewShareId = viewShareRes.body.data.id as string;

    // Unauthenticated requests to restricted share edit endpoints must fail with 401.
    const unauthRename = await request(app)
      .patch(`/api/v1/shares/with-me/${editShareId}/rename`)
      .send({ name: "unauth.txt" });
    expect(unauthRename.status).toBe(401);

    // VIEW recipient cannot rename or upload a new version (403).
    const viewerRename = await request(app)
      .patch(`/api/v1/shares/with-me/${viewShareId}/rename`)
      .set("Authorization", "Bearer " + viewerToken)
      .send({ name: "viewer-blocked.txt" });
    expect(viewerRename.status).toBe(403);

    const viewerUpload = await request(app)
      .post(`/api/v1/shares/with-me/${viewShareId}/versions`)
      .set("Authorization", "Bearer " + viewerToken)
      .attach("file", Buffer.from("blocked-v2"), {
        filename: "blocked.txt",
        contentType: "text/plain",
      });
    expect(viewerUpload.status).toBe(403);

    // EDIT recipient CAN rename and upload a new version.
    const editorRename = await request(app)
      .patch(`/api/v1/shares/with-me/${editShareId}/rename`)
      .set("Authorization", "Bearer " + editorToken)
      .send({ name: "collaborated.txt" });
    expect(editorRename.status).toBe(200);
    expect(editorRename.body.data.name).toBe("collaborated.txt");

    const editorUpload = await request(app)
      .post(`/api/v1/shares/with-me/${editShareId}/versions`)
      .set("Authorization", "Bearer " + editorToken)
      .attach("file", Buffer.from("updated-by-editor"), {
        filename: "collaborated-v2.txt",
        contentType: "text/plain",
      });
    expect(editorUpload.status).toBe(201);
    expect(editorUpload.body.data.file.name).toBe("collaborated-v2.txt");

    // EDIT recipient CANNOT perform owner-only operations (trash, move, share, revoke).
    const editorTrash = await request(app)
      .delete(`/api/v1/files/${file.id}`)
      .set("Authorization", "Bearer " + editorToken);
    expect(editorTrash.status).toBe(404);

    const editorMove = await request(app)
      .patch(`/api/v1/files/${file.id}/move`)
      .set("Authorization", "Bearer " + editorToken)
      .send({ folderId: null });
    expect(editorMove.status).toBe(404);

    const editorCreateShare = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + editorToken)
      .send({ permission: "VIEW" });
    expect(editorCreateShare.status).toBe(404);

    const editorRevoke = await request(app)
      .delete(`/api/v1/shares/${viewShareId}`)
      .set("Authorization", "Bearer " + editorToken);
    expect(editorRevoke.status).toBe(404);

    // Public links (both VIEW and EDIT) work unauthenticated for download,
    // and return 404 when invalid, expired, or revoked.
    const publicEditRes = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + ownerToken)
      .send({ permission: "EDIT" });
    expect(publicEditRes.status).toBe(201);
    const publicEditId = publicEditRes.body.data.id as string;
    const publicEditToken = publicEditRes.body.data.token as string;

    const publicDownload = await request(app).get(
      `/api/v1/shared/${encodeURIComponent(publicEditToken)}`,
    );
    expect(publicDownload.status).toBe(200);
    expect(publicDownload.text).toBe("updated-by-editor");

    const invalidPublic = await request(app).get(
      "/api/v1/shared/not-a-valid-token",
    );
    expect(invalidPublic.status).toBe(404);

    // Revoke public link -> 404
    const revokeRes = await request(app)
      .delete(`/api/v1/shares/${publicEditId}`)
      .set("Authorization", "Bearer " + ownerToken);
    expect(revokeRes.status).toBe(200);

    const revokedDownload = await request(app).get(
      `/api/v1/shared/${encodeURIComponent(publicEditToken)}`,
    );
    expect(revokedDownload.status).toBe(404);

    // Expired public link -> 404
    const expiredShareRes = await request(app)
      .post(`/api/v1/shares/files/${file.id}`)
      .set("Authorization", "Bearer " + ownerToken)
      .send({
        permission: "VIEW",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    expect(expiredShareRes.status).toBe(201);
    await prisma.shareLink.update({
      where: { id: expiredShareRes.body.data.id as string },
      data: { expiresAt: new Date(Date.now() - 10_000) },
    });

    const expiredDownload = await request(app).get(
      `/api/v1/shared/${encodeURIComponent(expiredShareRes.body.data.token as string)}`,
    );
    expect(expiredDownload.status).toBe(404);
  });
});
