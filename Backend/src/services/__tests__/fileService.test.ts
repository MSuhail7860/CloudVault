import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config/database.js", () => ({
  prisma: {
    folder: {
      findFirst: vi.fn(),
    },
    file: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    fileVersion: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    shareLink: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    storageObjectTask: {
      create: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));

vi.mock("../../jobs/queues.js", () => ({
  enqueueFileProcessingJob: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../storageService.js", () => ({
  uploadObject: vi.fn(),
  downloadObject: vi.fn(),
  deleteObject: vi.fn(),
}));

import { prisma } from "../../config/database.js";
import { enqueueFileProcessingJob } from "../../jobs/queues.js";
import {
  uploadObject,
  downloadObject,
  deleteObject,
} from "../storageService.js";
import {
  uploadFile,
  listFiles,
  getFileForDownload,
  renameFile,
  moveFile,
  moveFileToTrash,
  listTrashedFiles,
  restoreFileFromTrash,
  permanentlyDeleteFile,
  uploadFileVersion,
  listFileVersions,
  restoreFileVersion,
  downloadFileVersion,
} from "../fileService.js";
import {
  revokeShareLink,
  updateSharePermission,
  uploadSharedFileVersionForUser,
} from "../shareService.js";

const db = vi.mocked(prisma);
const enqueueFileProcessing = vi.mocked(enqueueFileProcessingJob);
const storageUpload = vi.mocked(uploadObject);
const storageDownload = vi.mocked(downloadObject);
const storageDelete = vi.mocked(deleteObject);

const ownerId = "user-1";
const fileId = "file-1";
const storageKey = `${ownerId}/storage-object-1`;

const activeFile = {
  id: fileId,
  name: "report.pdf",
  originalName: "report.pdf",
  mimeType: "application/pdf",
  size: BigInt(1024),
  storageKey,
  ownerId,
  folderId: null,
  createdAt: new Date("2026-10-01T10:00:00Z"),
  updatedAt: new Date("2026-10-01T10:00:00Z"),
};

const appError = async (
  promise: Promise<unknown>,
  message: string,
  statusCode: number,
) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toMatchObject({ message, statusCode });
};

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return { promise, resolve };
};

type SharedUploadTestState = {
  permission: "EDIT" | "VIEW";
  revokedAt: Date | null;
  expiresAt: Date | null;
};

const configureSharedUploadShare = (state: SharedUploadTestState) => {
  vi.mocked(db.shareLink.findFirst).mockImplementation((async () => {
    if (
      state.revokedAt ||
      (state.expiresAt && state.expiresAt.getTime() <= Date.now())
    ) {
      return null;
    }

    return {
      id: "share-1",
      permission: state.permission,
      revokedAt: state.revokedAt,
      expiresAt: state.expiresAt,
      file: { id: fileId, ownerId, name: "report.pdf" },
    } as never;
  }) as never);

  vi.mocked(db.shareLink.update).mockImplementation((async ({
    data,
  }: { data: Record<string, unknown> }) => {
    Object.assign(state, data);
    return {
      id: "share-1",
      fileId,
      permission: state.permission,
      revokedAt: state.revokedAt,
      expiresAt: state.expiresAt,
      updatedAt: new Date(),
    } as never;
  }) as never);
};

beforeEach(() => {
  vi.resetAllMocks();
  enqueueFileProcessing.mockResolvedValue(undefined);
  vi.mocked(db.$executeRaw).mockResolvedValue(1 as never);
  vi.mocked(db.file.count).mockResolvedValue(0);
  vi.mocked(db.storageObjectTask.create).mockResolvedValue({
    id: "reservation-1",
  } as never);
  vi.mocked(db.storageObjectTask.deleteMany).mockResolvedValue({
    count: 1,
  } as never);
  vi.mocked(db.$transaction).mockImplementation(
    (async (callback: (transaction: unknown) => Promise<unknown>) =>
      callback(db as never)) as never,
  );
});

describe("uploadFile", () => {
  const input = {
    ownerId,
    originalName: " report.pdf ",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7\n"),
  };

  it("uploads a file, creates its database record, and enqueues processing", async () => {
    vi.mocked(db.file.create).mockResolvedValue({
      ...activeFile,
      name: "report.pdf",
      originalName: "report.pdf",
    } as never);

    const result = await uploadFile(input);

    expect(storageUpload).toHaveBeenCalledOnce();
    expect(storageUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        body: input.buffer,
        contentType: input.mimeType,
      }),
    );

    const uploadArgs = storageUpload.mock.calls[0]![0];

    expect(uploadArgs.key).toMatch(new RegExp(`^${ownerId}/`));
    expect(uploadArgs.key).not.toContain("report.pdf");

    expect(db.file.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "report.pdf",
          originalName: "report.pdf",
          ownerId,
          mimeType: "application/pdf",
          size: BigInt(input.buffer.length),
          folderId: null,
        }),
      }),
    );

    expect(enqueueFileProcessing).toHaveBeenCalledOnce();
    expect(enqueueFileProcessing).toHaveBeenCalledWith(fileId);

    expect(result).toBeDefined();
  });

  it("rejects an empty filename", async () => {
    await appError(
      uploadFile({ ...input, originalName: "   " }),
      "File name cannot be empty",
      400,
    );

    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects filenames with path traversal characters", async () => {
    await appError(
      uploadFile({ ...input, originalName: "../evil.txt" }),
      "File name contains invalid characters",
      400,
    );
    await appError(
      uploadFile({ ...input, originalName: "path/to/evil.txt" }),
      "File name contains invalid characters",
      400,
    );
    await appError(
      uploadFile({ ...input, originalName: "evil\0.txt" }),
      "File name contains invalid characters",
      400,
    );

    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects an empty file", async () => {
    await appError(
      uploadFile({ ...input, buffer: Buffer.alloc(0) }),
      "Uploaded file is empty",
      400,
    );

    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects a file larger than 10 MB", async () => {
    await appError(
      uploadFile({
        ...input,
        buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
      }),
      "File size cannot exceed 10 MB",
      413,
    );

    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects an invalid content type", async () => {
    await appError(
      uploadFile({ ...input, mimeType: "" }),
      "A valid content type is required",
      400,
    );

    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects previewable file types whose content signature does not match", async () => {
    await appError(
      uploadFile({
        ...input,
        mimeType: "image/png",
        buffer: Buffer.from("not an image"),
      }),
      "Image content does not match its declared type",
      400,
    );
    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("rejects a folder that does not belong to the user", async () => {
    vi.mocked(db.folder.findFirst).mockResolvedValue(null);

    await appError(
      uploadFile({ ...input, folderId: "other-users-folder" }),
      "Folder not found",
      404,
    );

    expect(storageUpload).not.toHaveBeenCalled();
    expect(db.file.create).not.toHaveBeenCalled();
  });

  it("cleans up storage if database creation fails", async () => {
    const dbError = new Error("Database unavailable");

    vi.mocked(db.file.create).mockRejectedValue(dbError);
    storageDelete.mockResolvedValue(undefined);

    await expect(uploadFile(input)).rejects.toBe(dbError);

    expect(storageUpload).toHaveBeenCalledOnce();
    expect(storageDelete).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "reservation-1", status: "UPLOADING" },
      }),
    );
    expect(enqueueFileProcessing).not.toHaveBeenCalled();
  });

  it("schedules durable cleanup when the request aborts after storage succeeds", async () => {
    const abortController = new AbortController();
    storageUpload.mockImplementationOnce(async () => {
      abortController.abort();
    });

    await expect(
      uploadFile({ ...input, abortSignal: abortController.signal }),
    ).rejects.toMatchObject({
      statusCode: 408,
      message: "Upload request timed out",
    });

    expect(db.file.create).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "reservation-1", status: "UPLOADING" },
      }),
    );
    expect(enqueueFileProcessing).not.toHaveBeenCalled();
  });

  it("keeps a persisted file when job enqueue fails and logs only safe metadata", async () => {
    vi.mocked(db.file.create).mockResolvedValue({
      ...activeFile,
      name: "report.pdf",
      originalName: "report.pdf",
    } as never);
    enqueueFileProcessing.mockRejectedValueOnce(
      new Error("credential=must-not-be-logged"),
    );
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(uploadFile(input)).resolves.toBeDefined();

    expect(db.file.create).toHaveBeenCalledOnce();
    expect(storageDelete).not.toHaveBeenCalled();
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain("must-not-be-logged");
    errorLog.mockRestore();
  });

  it("preserves the database error if storage cleanup also fails", async () => {
    const dbError = new Error("Database unavailable");

    vi.mocked(db.file.create).mockRejectedValue(dbError);
    vi.mocked(db.storageObjectTask.updateMany).mockRejectedValue(
      new Error("Database unavailable while scheduling cleanup"),
    );

    await expect(uploadFile(input)).rejects.toBe(dbError);
    expect(enqueueFileProcessing).not.toHaveBeenCalled();
  });
});

describe("listFiles", () => {
  it("lists active files and converts BigInt sizes to strings", async () => {
    vi.mocked(db.file.findMany).mockResolvedValue([
      { ...activeFile, processingStatus: "COMPLETED" },
    ] as never);
    vi.mocked(db.file.count).mockResolvedValue(1);

    const result = await listFiles({ ownerId });

    expect(db.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId, folderId: null, deletedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: 0,
        take: 100,
      }),
    );

    expect(result.items[0]!.size).toBe("1024");
    expect(result.items[0]!.processingStatus).toBe("COMPLETED");
    expect(result.pagination).toEqual({
      page: 1,
      limit: 100,
      total: 1,
      totalPages: 1,
    });
  });

  it("filters by the requested folder", async () => {
    vi.mocked(db.file.findMany).mockResolvedValue([]);

    await listFiles({ ownerId, folderId: "folder-1" });

    expect(db.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ownerId,
          folderId: "folder-1",
          deletedAt: null,
        },
      }),
    );
  });

  it("combines MIME type, sorting, and pagination filters", async () => {
    vi.mocked(db.file.findMany).mockResolvedValue([]);
    await listFiles({
      ownerId,
      mimeType: "image/*",
      page: 2,
      limit: 5,
      sortBy: "size",
      sortOrder: "asc",
    });

    expect(db.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ownerId,
          folderId: null,
          deletedAt: null,
          mimeType: { startsWith: "image/" },
        },
        orderBy: [{ size: "asc" }, { id: "asc" }],
        skip: 5,
        take: 5,
      }),
    );
  });

  it("rejects pages whose offset exceeds the safe integer range", async () => {
    await appError(
      listFiles({ ownerId, page: Number.MAX_SAFE_INTEGER, limit: 100 }),
      "Page is out of range",
      400,
    );
    expect(db.file.findMany).not.toHaveBeenCalled();
  });
});

describe("getFileForDownload", () => {
  it("downloads an active file belonging to the user", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(activeFile as never);

    const object = { body: "mock file body" };
    storageDownload.mockResolvedValue(object as never);

    const result = await getFileForDownload({ fileId, ownerId });

    expect(db.file.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId, ownerId, deletedAt: null },
      }),
    );
    expect(storageDownload).toHaveBeenCalledWith(storageKey);
    expect(result.file.size).toBe("1024");
    expect(result.object).toBe(object);
  });

  it("rejects a missing or inaccessible file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      getFileForDownload({ fileId, ownerId }),
      "File not found",
      404,
    );

    expect(storageDownload).not.toHaveBeenCalled();
  });
});

describe("renameFile", () => {
  it("renames an active file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);

    vi.mocked(db.file.update).mockResolvedValue({
      ...activeFile,
      name: "new-name.pdf",
      originalName: "new-name.pdf",
    } as never);

    await renameFile({ fileId, ownerId, newName: " new-name.pdf " });

    expect(db.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: {
          name: "new-name.pdf",
          originalName: "new-name.pdf",
        },
      }),
    );
  });

  it("rejects an empty name", async () => {
    await appError(
      renameFile({ fileId, ownerId, newName: "  " }),
      "File name cannot be empty",
      400,
    );

    expect(db.file.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a missing or inaccessible file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      renameFile({ fileId, ownerId, newName: "new.pdf" }),
      "File not found",
      404,
    );

    expect(db.file.update).not.toHaveBeenCalled();
  });
});

describe("moveFile", () => {
  it("moves an active file into an owned folder", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);
    vi.mocked(db.folder.findFirst).mockResolvedValue({
      id: "folder-1",
    } as never);

    vi.mocked(db.file.update).mockResolvedValue({
      ...activeFile,
      folderId: "folder-1",
    } as never);

    await moveFile({ fileId, ownerId, folderId: "folder-1" });

    expect(db.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: { folderId: "folder-1" },
      }),
    );
  });

  it("moves an active file to the root folder", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);

    vi.mocked(db.file.update).mockResolvedValue({
      ...activeFile,
      folderId: null,
    } as never);

    await moveFile({ fileId, ownerId, folderId: null });

    expect(db.folder.findFirst).not.toHaveBeenCalled();
    expect(db.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: { folderId: null },
      }),
    );
  });

  it("rejects a missing or inaccessible file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      moveFile({ fileId, ownerId, folderId: "folder-1" }),
      "File not found",
      404,
    );

    expect(db.file.update).not.toHaveBeenCalled();
  });

  it("rejects a missing or inaccessible destination folder", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);
    vi.mocked(db.folder.findFirst).mockResolvedValue(null);

    await appError(
      moveFile({ fileId, ownerId, folderId: "folder-1" }),
      "Folder not found",
      404,
    );

    expect(db.file.update).not.toHaveBeenCalled();
  });
});

describe("moveFileToTrash", () => {
  it("moves an active file to Trash without deleting storage", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);

    vi.mocked(db.file.update).mockResolvedValue({
      id: fileId,
      name: "report.pdf",
      deletedAt: new Date(),
    } as never);

    await moveFileToTrash({ fileId, ownerId });

    expect(db.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: { deletedAt: expect.any(Date) },
      }),
    );

    expect(storageDelete).not.toHaveBeenCalled();
  });

  it("rejects a missing or inaccessible file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      moveFileToTrash({ fileId, ownerId }),
      "File not found",
      404,
    );

    expect(db.file.update).not.toHaveBeenCalled();
  });
});

describe("listTrashedFiles", () => {
  it("lists trashed files and converts sizes to strings", async () => {
    vi.mocked(db.file.findMany).mockResolvedValue([
      { ...activeFile, deletedAt: new Date() },
    ] as never);

    const result = await listTrashedFiles({ ownerId });

    expect(db.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ownerId,
          deletedAt: { not: null },
        },
        orderBy: { deletedAt: "desc" },
      }),
    );

    expect(result[0]!.size).toBe("1024");
  });
});

describe("restoreFileFromTrash", () => {
  it("restores a trashed file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({ id: fileId } as never);

    vi.mocked(db.file.update).mockResolvedValue({ ...activeFile } as never);

    await restoreFileFromTrash({ fileId, ownerId });

    expect(db.file.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: fileId,
          ownerId,
          deletedAt: { not: null },
        },
      }),
    );

    expect(db.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: { deletedAt: null },
      }),
    );
  });

  it("rejects a file that is not in Trash", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      restoreFileFromTrash({ fileId, ownerId }),
      "Trashed file not found",
      404,
    );

    expect(db.file.update).not.toHaveBeenCalled();
  });
});

describe("permanentlyDeleteFile", () => {
  it("deletes storage and the database record for a trashed file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      versions: [],
    } as never);

    storageDelete.mockResolvedValue(undefined);
    vi.mocked(db.file.delete).mockResolvedValue({ id: fileId } as never);

    const result = await permanentlyDeleteFile({ fileId, ownerId });

    expect(db.file.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: fileId,
          ownerId,
          deletedAt: { not: null },
        },
      }),
    );

    expect(storageDelete).toHaveBeenCalledWith(storageKey);
    expect(db.file.delete).toHaveBeenCalledWith({
      where: { id: fileId },
      select: { id: true },
    });
    expect(result).toEqual({ id: fileId });
  });

  it("rejects a file that is not in Trash", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue(null);

    await appError(
      permanentlyDeleteFile({ fileId, ownerId }),
      "Trashed file not found",
      404,
    );

    expect(storageDelete).not.toHaveBeenCalled();
    expect(db.file.delete).not.toHaveBeenCalled();
  });

  it("preserves the database record if storage deletion fails", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      versions: [],
    } as never);

    storageDelete.mockRejectedValue(new Error("Storage unavailable"));

    await expect(
      permanentlyDeleteFile({ fileId, ownerId }),
    ).rejects.toThrow("Storage unavailable");

    expect(db.file.delete).not.toHaveBeenCalled();
  });
});

describe("uploadFileVersion", () => {
  it("saves the previous content and updates the file to the new version", async () => {
    const buffer = Buffer.from("%PDF-1.7\nnew PDF content");
    const previousSize = BigInt(1024);
    const newSize = BigInt(buffer.length);
    const now = new Date();

    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: previousSize,
    } as never);

    const tx = {
      file: {
        findFirst: vi.fn().mockResolvedValue({
          id: fileId,
          storageKey,
          mimeType: "application/pdf",
          size: previousSize,
        }),
        update: vi.fn().mockResolvedValue({
          id: fileId,
          name: "report.pdf",
          originalName: "report.pdf",
          mimeType: "application/pdf",
          size: newSize,
          updatedAt: now,
        }),
      },
      fileVersion: {
        findFirst: vi.fn().mockResolvedValue({ version: 1 }),
        create: vi.fn().mockResolvedValue({
          id: "version-2",
          version: 2,
          mimeType: "application/pdf",
          size: previousSize,
          createdAt: now,
        }),
      },
      storageObjectTask: {
        create: vi.fn().mockResolvedValue({ id: "reservation-1" }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      shareLink: {
        findFirst: vi.fn().mockResolvedValue({ permission: "EDIT" }),
      },
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    vi.mocked(db.$transaction).mockImplementation(
      (async (callback: (transaction: unknown) => Promise<unknown>) =>
        callback(tx)) as never,
    );

    storageUpload.mockResolvedValue(undefined);

    const result = await uploadFileVersion({
      fileId,
      ownerId,
      actorUserId: "recipient-1",
      shareId: "share-1",
      originalName: "report.pdf",
      mimeType: "application/pdf",
      buffer,
    });

    expect(tx.$executeRaw).toHaveBeenCalledWith(expect.anything(), ownerId);
    expect(tx.shareLink.findFirst).toHaveBeenCalledWith({
      where: {
        id: "share-1",
        fileId,
        createdById: ownerId,
        sharedWithId: "recipient-1",
        revokedAt: null,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
      },
      select: { permission: true },
    });

    expect(storageUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        body: buffer,
        contentType: "application/pdf",
      }),
    );

    expect(tx.fileVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fileId,
          version: 2,
          storageKey,
          mimeType: "application/pdf",
          size: previousSize,
        }),
      }),
    );

    expect(tx.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: expect.objectContaining({
          name: "report.pdf",
          originalName: "report.pdf",
          mimeType: "application/pdf",
          size: newSize,
        }),
      }),
    );

    expect(result.version.version).toBe(2);
    expect(result.version.size).toBe(previousSize.toString());
    expect(result.file.size).toBe(newSize.toString());
  });

  it("allows a direct owner upload without share revalidation", async () => {
    const buffer = Buffer.from("%PDF-1.7\nowner update");
    const previousSize = BigInt(1024);

    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: previousSize,
    } as never);
    vi.mocked(db.fileVersion.findFirst).mockResolvedValue({ version: 1 } as never);
    vi.mocked(db.fileVersion.create).mockResolvedValue({
      id: "version-2",
      version: 2,
      mimeType: "application/pdf",
      size: previousSize,
      createdAt: new Date(),
    } as never);
    vi.mocked(db.file.update).mockResolvedValue({
      id: fileId,
      name: "report.pdf",
      originalName: "report.pdf",
      mimeType: "application/pdf",
      size: BigInt(buffer.length),
      updatedAt: new Date(),
    } as never);
    storageUpload.mockResolvedValue(undefined);

    await uploadFileVersion({
      fileId,
      ownerId,
      originalName: "report.pdf",
      mimeType: "application/pdf",
      buffer,
    });

    expect(db.shareLink.findFirst).not.toHaveBeenCalled();
  });

  it("rejects an upload when the share is revoked during storage upload", async () => {
    const uploadStarted = createDeferred();
    const resumeUpload = createDeferred();
    const buffer = Buffer.from("%PDF-1.7\nrevoked update");
    const previousSize = BigInt(1024);
    const shareState: SharedUploadTestState = {
      permission: "EDIT",
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: previousSize,
    } as never);
    configureSharedUploadShare(shareState);
    storageUpload.mockImplementation(async () => {
      uploadStarted.resolve();
      await resumeUpload.promise;
    });

    const uploadPromise = uploadSharedFileVersionForUser({
      shareId: "share-1",
      userId: "recipient-1",
      originalName: "report.pdf",
      mimeType: "application/pdf",
      buffer,
    });

    await uploadStarted.promise;
    const revoked = await revokeShareLink({
      shareLinkId: "share-1",
      ownerId,
    });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    resumeUpload.resolve();

    await appError(
      uploadPromise,
      "Shared file not found or access has expired",
      404,
    );

    expect(db.fileVersion.create).not.toHaveBeenCalled();
    expect(db.file.update).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledTimes(1);
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledWith({
      where: { id: "reservation-1", status: "UPLOADING" },
      data: {
        status: "PENDING_CLEANUP",
        leaseUntil: null,
        nextAttemptAt: expect.any(Date),
      },
    });
  });

  it("rejects an upload when EDIT is downgraded during storage upload", async () => {
    const uploadStarted = createDeferred();
    const resumeUpload = createDeferred();
    const buffer = Buffer.from("%PDF-1.7\ndowngraded update");
    const previousSize = BigInt(1024);
    const shareState: SharedUploadTestState = {
      permission: "EDIT",
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: previousSize,
    } as never);
    configureSharedUploadShare(shareState);
    storageUpload.mockImplementation(async () => {
      uploadStarted.resolve();
      await resumeUpload.promise;
    });

    const uploadPromise = uploadSharedFileVersionForUser({
      shareId: "share-1",
      userId: "recipient-1",
      originalName: "report.pdf",
      mimeType: "application/pdf",
      buffer,
    });

    await uploadStarted.promise;
    const updated = await updateSharePermission({
      shareLinkId: "share-1",
      ownerId,
      permission: "VIEW",
    });
    expect(updated.permission).toBe("VIEW");
    resumeUpload.resolve();

    await appError(
      uploadPromise,
      "You do not have permission to edit this shared file",
      403,
    );

    expect(db.fileVersion.create).not.toHaveBeenCalled();
    expect(db.file.update).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledTimes(1);
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledWith({
      where: { id: "reservation-1", status: "UPLOADING" },
      data: {
        status: "PENDING_CLEANUP",
        leaseUntil: null,
        nextAttemptAt: expect.any(Date),
      },
    });
  });

  it("rejects an upload when the share expires during storage upload", async () => {
    const uploadStarted = createDeferred();
    const resumeUpload = createDeferred();
    const buffer = Buffer.from("%PDF-1.7\nexpired update");
    const previousSize = BigInt(1024);
    const shareState: SharedUploadTestState = {
      permission: "EDIT",
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    vi.mocked(db.file.findFirst).mockResolvedValue({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: previousSize,
    } as never);
    configureSharedUploadShare(shareState);
    storageUpload.mockImplementation(async () => {
      uploadStarted.resolve();
      await resumeUpload.promise;
    });

    const uploadPromise = uploadSharedFileVersionForUser({
      shareId: "share-1",
      userId: "recipient-1",
      originalName: "report.pdf",
      mimeType: "application/pdf",
      buffer,
    });

    await uploadStarted.promise;
    shareState.expiresAt = new Date(Date.now() - 1);
    resumeUpload.resolve();

    await appError(
      uploadPromise,
      "Shared file not found or access has expired",
      404,
    );

    expect(db.fileVersion.create).not.toHaveBeenCalled();
    expect(db.file.update).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledTimes(1);
    expect(db.storageObjectTask.updateMany).toHaveBeenCalledWith({
      where: { id: "reservation-1", status: "UPLOADING" },
      data: {
        status: "PENDING_CLEANUP",
        leaseUntil: null,
        nextAttemptAt: expect.any(Date),
      },
    });
  });

  it("rejects a missing or inaccessible file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValueOnce(null);

    await appError(
      uploadFileVersion({
        fileId,
        ownerId,
        originalName: "report.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.7\nnew content"),
      }),
      "File not found",
      404,
    );

    expect(storageUpload).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("deletes the newly uploaded object when the database transaction fails", async () => {
    const databaseError = new Error("Database transaction failed");

    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: BigInt(1024),
    } as never);

    storageUpload.mockResolvedValue(undefined);
    vi.mocked(db.$transaction)
      .mockImplementationOnce(
        (async (callback: (transaction: unknown) => Promise<unknown>) =>
          callback(db)) as never,
      )
      .mockRejectedValueOnce(databaseError);

    await expect(
      uploadFileVersion({
        fileId,
        ownerId,
        originalName: "report.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.7\nnew content"),
      }),
    ).rejects.toBe(databaseError);

    expect(storageUpload).toHaveBeenCalledOnce();
    expect(storageDelete).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalled();
  });

  describe("downloadFileVersion", () => {
    it("downloads a specific historical version of an active file", async () => {
      vi.mocked(db.file.findFirst).mockResolvedValue({
        id: "file-1",
        name: "test.txt",
        originalName: "test.txt",
      } as never);

      vi.mocked(db.fileVersion.findFirst).mockResolvedValue({
        id: "version-1",
        version: 1,
        mimeType: "text/plain",
        size: 50n,
        storageKey: "user-1/old-key",
      } as never);

      const mockBody = {
        transformToByteArray: async () => new Uint8Array(Buffer.from("old")),
      };
      storageDownload.mockResolvedValueOnce({ Body: mockBody } as never);

      const result = await downloadFileVersion({
        fileId: "file-1",
        versionId: "version-1",
        ownerId: "user-1",
      });

      expect(result.version.version).toBe(1);
      expect(result.file.name).toBe("test.txt");
      expect(storageDownload).toHaveBeenCalledWith("user-1/old-key");
    });

    it("rejects when the file is not found or not owned by user", async () => {
      vi.mocked(db.file.findFirst).mockResolvedValue(null);

      await expect(
        downloadFileVersion({
          fileId: "file-1",
          versionId: "version-1",
          ownerId: "user-1",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});

describe("listFileVersions", () => {
  it("lists versions in descending order and converts sizes to strings", async () => {
    const now = new Date();

    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
    } as never);

    vi.mocked(db.fileVersion.findMany).mockResolvedValueOnce([
      {
        id: "version-2",
        version: 2,
        mimeType: "application/pdf",
        size: BigInt(2048),
        createdAt: now,
      },
      {
        id: "version-1",
        version: 1,
        mimeType: "application/pdf",
        size: BigInt(1024),
        createdAt: now,
      },
    ] as never);

    const result = await listFileVersions({ fileId, ownerId });

    expect(db.fileVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { fileId },
        orderBy: { version: "desc" },
      }),
    );

    expect(result).toHaveLength(2);
    expect(result[0]!.version).toBe(2);
    expect(result[0]!.size).toBe("2048");
    expect(result[1]!.version).toBe(1);
    expect(result[1]!.size).toBe("1024");
  });

  it("rejects a missing or trashed file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValueOnce(null);

    await appError(
      listFileVersions({ fileId, ownerId }),
      "File not found",
      404,
    );

    expect(db.fileVersion.findMany).not.toHaveBeenCalled();
  });
});

describe("restoreFileVersion", () => {
  it("restores historical content and preserves the replaced content", async () => {
    const historicalContent = Buffer.from("previous PDF content");
    const historicalSize = BigInt(historicalContent.length);
    const currentSize = BigInt(1024);
    const now = new Date();

    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: currentSize,
    } as never);

    vi.mocked(db.fileVersion.findFirst).mockResolvedValueOnce({
      id: "version-1",
      storageKey: `${ownerId}/old-object`,
      mimeType: "application/pdf",
      size: historicalSize,
    } as never);

    storageDownload.mockResolvedValueOnce({
      Body: {
        transformToByteArray: async () =>
          new Uint8Array(historicalContent),
      },
    } as never);

    const tx = {
      file: {
        findFirst: vi.fn().mockResolvedValue({
          id: fileId,
          storageKey,
          mimeType: "application/pdf",
          size: currentSize,
        }),
        update: vi.fn().mockResolvedValue({
          id: fileId,
          name: "report.pdf",
          originalName: "report.pdf",
          mimeType: "application/pdf",
          size: historicalSize,
          updatedAt: now,
        }),
      },
      fileVersion: {
        findFirst: vi.fn().mockResolvedValue({ version: 1 }),
        create: vi.fn().mockResolvedValue({
          id: "version-2",
          version: 2,
          mimeType: "application/pdf",
          size: currentSize,
          createdAt: now,
        }),
      },
      storageObjectTask: {
        create: vi.fn().mockResolvedValue({ id: "reservation-1" }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    vi.mocked(db.$transaction).mockImplementation(
      (async (callback: (transaction: unknown) => Promise<unknown>) =>
        callback(tx)) as never,
    );

    storageUpload.mockResolvedValue(undefined);

    const result = await restoreFileVersion({
      fileId,
      versionId: "version-1",
      ownerId,
    });

    expect(storageDownload).toHaveBeenCalledWith(
      `${ownerId}/old-object`,
    );

    expect(storageUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        body: historicalContent,
        contentType: "application/pdf",
      }),
    );

    expect(tx.fileVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fileId,
          version: 2,
          storageKey,
          mimeType: "application/pdf",
          size: currentSize,
        }),
      }),
    );

    expect(tx.file.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: fileId },
        data: expect.objectContaining({
          storageKey: expect.stringMatching(new RegExp(`^${ownerId}/`)),
          mimeType: "application/pdf",
          size: historicalSize,
        }),
      }),
    );

    expect(result.savedCurrentVersion.version).toBe(2);
    expect(result.savedCurrentVersion.size).toBe(currentSize.toString());
    expect(result.file.size).toBe(historicalSize.toString());
  });

  it("rejects a missing or trashed file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValueOnce(null);

    await appError(
      restoreFileVersion({
        fileId,
        versionId: "version-1",
        ownerId,
      }),
      "File not found",
      404,
    );

    expect(db.fileVersion.findFirst).not.toHaveBeenCalled();
    expect(storageDownload).not.toHaveBeenCalled();
  });

  it("rejects a version that does not belong to the file", async () => {
    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: BigInt(1024),
    } as never);

    vi.mocked(db.fileVersion.findFirst).mockResolvedValueOnce(null);

    await appError(
      restoreFileVersion({
        fileId,
        versionId: "missing-version",
        ownerId,
      }),
      "File version not found",
      404,
    );

    expect(storageDownload).not.toHaveBeenCalled();
    expect(storageUpload).not.toHaveBeenCalled();
  });

  it("deletes the restored object when the database transaction fails", async () => {
    const databaseError = new Error("Database transaction failed");

    vi.mocked(db.file.findFirst).mockResolvedValueOnce({
      id: fileId,
      storageKey,
      mimeType: "application/pdf",
      size: BigInt(1024),
    } as never);

    vi.mocked(db.fileVersion.findFirst).mockResolvedValueOnce({
      id: "version-1",
      storageKey: `${ownerId}/old-object`,
      mimeType: "application/pdf",
      size: BigInt(20),
    } as never);

    storageDownload.mockResolvedValueOnce({
      Body: {
        transformToByteArray: async () =>
          new Uint8Array(Buffer.from("historical content")),
      },
    } as never);

    storageUpload.mockResolvedValue(undefined);
    vi.mocked(db.$transaction)
      .mockImplementationOnce(
        (async (callback: (transaction: unknown) => Promise<unknown>) =>
          callback(db)) as never,
      )
      .mockRejectedValueOnce(databaseError);

    await expect(
      restoreFileVersion({
        fileId,
        versionId: "version-1",
        ownerId,
      }),
    ).rejects.toBe(databaseError);

    expect(storageUpload).toHaveBeenCalledOnce();
    expect(storageDelete).not.toHaveBeenCalled();
    expect(db.storageObjectTask.updateMany).toHaveBeenCalled();
  });

  describe("downloadFileVersion", () => {
    it("downloads a specific historical version of an active file", async () => {
      vi.mocked(db.file.findFirst).mockResolvedValue({
        id: "file-1",
        name: "test.txt",
        originalName: "test.txt",
      } as never);

      vi.mocked(db.fileVersion.findFirst).mockResolvedValue({
        id: "version-1",
        version: 1,
        mimeType: "text/plain",
        size: 50n,
        storageKey: "user-1/old-key",
      } as never);

      const mockBody = {
        transformToByteArray: async () => new Uint8Array(Buffer.from("old")),
      };
      storageDownload.mockResolvedValueOnce({ Body: mockBody } as never);

      const result = await downloadFileVersion({
        fileId: "file-1",
        versionId: "version-1",
        ownerId: "user-1",
      });

      expect(result.version.version).toBe(1);
      expect(result.file.name).toBe("test.txt");
      expect(storageDownload).toHaveBeenCalledWith("user-1/old-key");
    });

    it("rejects when the file is not found or not owned by user", async () => {
      vi.mocked(db.file.findFirst).mockResolvedValue(null);

      await expect(
        downloadFileVersion({
          fileId: "file-1",
          versionId: "version-1",
          ownerId: "user-1",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
