import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArchiveError } from "./archive.ts";
import { FilesystemArchive } from "./filesystem.ts";
import { storageFault } from "./storage-fault.ts";

const errno = (code: string) => Object.assign(new Error(code), { code, syscall: "write" });
const caught = (run: Promise<unknown>) => run.catch((error: unknown) => error);

describe("storageFault", () => {
  it("names what the system says of a storage that does not work", () => {
    for (const code of ["ENOSPC", "EROFS", "EIO", "ESTALE", "EACCES"]) {
      expect(storageFault(errno(code))).toBe(code);
    }
  });

  it("reads the archive's own word for it, and the system's under it", () => {
    const error = new ArchiveError("UNAVAILABLE" as "NOT_FOUND", "the archive could not write");
    expect(storageFault(error)).toBe("UNAVAILABLE");
    expect(storageFault(Object.assign(error, { cause: errno("ENOSPC") }))).toBe("ENOSPC");
    // A network share, which the archive itself tells from a connection.
    expect(storageFault(Object.assign(error, { cause: errno("ETIMEDOUT") }))).toBe("ETIMEDOUT");
  });

  it("is not about one file, a bug or something else", () => {
    for (const error of [
      new ArchiveError("NOT_FOUND", "no object"),
      new ArchiveError("CORRUPTED", "damaged"),
      new TypeError("undefined is not a function"),
      errno("ENOENT"),
      errno("ENAMETOOLONG"),
      // A connection that was lost, or that cannot be opened for want of a file descriptor.
      Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" }),
      Object.assign(new Error("connect EMFILE"), { code: "EMFILE", syscall: "connect" }),
      // A code of that name from something else than the system.
      Object.assign(new Error("x"), { code: "EIO" }),
      undefined,
      "ENOSPC",
    ]) {
      expect(storageFault(error)).toBeUndefined();
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "is what a real folder that takes no file gives",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "libredi-archive-fault-"));
      const archive = await FilesystemArchive.open(root);
      await chmod(join(root, "tmp"), 0o500);
      try {
        const error = await caught(archive.put(new TextEncoder().encode("UNB")));
        expect(storageFault(error)).toBe("EACCES");
        // A file it does not have is another matter.
        expect(storageFault(await caught(archive.get("a".repeat(64))))).toBeUndefined();
      } finally {
        await chmod(join(root, "tmp"), 0o700);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
