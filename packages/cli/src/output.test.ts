import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import {
  chmod,
  chown,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WriteError, writeFiles, writeWhole } from "./output.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "libredi-output-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("writeWhole", () => {
  /** A file that takes at most `most` bytes in one write, and `room` bytes in all. */
  const file = (most: number, room = Number.POSITIVE_INFINITY) => {
    const taken: number[] = [];
    return {
      taken,
      write: (_fd: number, chunk: Uint8Array, offset: number, length: number): number => {
        if (taken.length >= room) {
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        }
        const n = Math.min(most, length);
        taken.push(...chunk.subarray(offset, offset + n));
        return n;
      },
    };
  };

  it("writes what a first write left", () => {
    const slow = file(7);
    writeWhole(1, "Sample biscuits à 1,00 €", slow.write);
    expect(new TextDecoder().decode(Uint8Array.from(slow.taken))).toBe("Sample biscuits à 1,00 €");
  });

  it("throws when the disk is full after a part of the file", () => {
    const full = file(7, 14);
    expect(() => writeWhole(1, "twenty characters...", full.write)).toThrow("ENOSPC");
  });

  it("throws, rather than try for ever, when nothing is taken", () => {
    expect(() => writeWhole(1, "text", () => 0)).toThrow("nothing was written");
  });

  it("writes nothing for an empty text", () => {
    expect(() => writeWhole(1, "", () => 0)).not.toThrow();
  });
});

/** What a file is and what it holds, asked of one open file and not of its name twice. */
async function look(
  path: string,
): Promise<{ text: string; mode: number; ino: number; gid: number }> {
  const file = await open(path);
  try {
    const { mode, ino, gid } = await file.stat();
    return { text: await file.readFile("utf8"), mode: mode & 0o777, ino, gid };
  } finally {
    await file.close();
  }
}

describe("writeFiles", () => {
  const folder = async (name: string): Promise<string> => {
    const path = join(work, name);
    await mkdir(path);
    return path;
  };

  it("writes every file, and leaves no other", async () => {
    const at = await folder("all");
    await writeFiles([
      { path: join(at, "headers.csv"), bytes: bytes("H;1\n") },
      { path: join(at, "lines.csv"), bytes: bytes("L;1\n") },
    ]);
    expect((await readdir(at)).sort()).toEqual(["headers.csv", "lines.csv"]);
    expect(await readFile(join(at, "lines.csv"), "utf8")).toBe("L;1\n");
  });

  it("leaves the files as they were when one of them cannot be written", async () => {
    const at = await folder("none");
    await writeFile(join(at, "headers.csv"), "yesterday");
    const failed = writeFiles([
      { path: join(at, "headers.csv"), bytes: bytes("today") },
      { path: join(at, "no-such-folder", "lines.csv"), bytes: bytes("today") },
    ]);
    await expect(failed).rejects.toBeInstanceOf(WriteError);
    const path = join(at, "no-such-folder", "lines.csv");
    // The name that was given, and not the temporary one.
    await expect(failed).rejects.toMatchObject({
      path,
      message: `ENOENT: no such file or directory, open '${path}'`,
    });
    expect(await readdir(at)).toEqual(["headers.csv"]);
    expect(await readFile(join(at, "headers.csv"), "utf8")).toBe("yesterday");
  });

  it("refuses a folder in the place of a file", async () => {
    const at = await folder("taken");
    await mkdir(join(at, "orders.csv"));
    await expect(writeFiles([{ path: join(at, "orders.csv"), bytes: bytes("x") }])).rejects.toThrow(
      "EISDIR",
    );
    expect(await readdir(at)).toEqual(["orders.csv"]);
  });

  it("keeps the permissions of a file it replaces", async () => {
    const at = await folder("mode");
    const path = join(at, "orders.csv");
    await writeFile(path, "yesterday");
    await chmod(path, 0o660);
    const before = await look(path);
    await writeFiles([{ path, bytes: bytes("today") }]);
    const after = await look(path);
    expect(after).toMatchObject({ mode: 0o660, text: "today" });
    expect(after.ino).not.toBe(before.ino); // a new file, and not the same written again
  });

  it("writes in its place a file of another group, which would not read a new one", async (test) => {
    const at = await folder("group");
    const path = join(at, "orders.csv");
    await writeFile(path, "yesterday");
    const { ino, gid } = await look(path);
    const other = process.getgroups?.().find((group) => group !== gid);
    if (other === undefined) return test.skip("the user of the tests is in one group only");
    await chown(path, -1, other);
    await writeFiles([{ path, bytes: bytes("today") }]);
    expect(await look(path)).toMatchObject({ ino, gid: other, text: "today" });
    expect(await readdir(at)).toEqual(["orders.csv"]);
  });

  it("touches nothing until every file is ready, those written in their place included", async () => {
    const at = await folder("order");
    await writeFile(join(at, "headers.csv"), "yesterday");
    await link(join(at, "headers.csv"), join(at, "second.csv"));
    for (const second of [join(at, "no-such-folder", "lines.csv"), at]) {
      await expect(
        writeFiles([
          { path: join(at, "headers.csv"), bytes: bytes("today") },
          { path: second, bytes: bytes("today") },
        ]),
      ).rejects.toMatchObject({ path: second });
      expect(await readFile(join(at, "headers.csv"), "utf8")).toBe("yesterday");
      expect((await readdir(at)).sort()).toEqual(["headers.csv", "second.csv"]);
    }
  });

  it("writes through /dev/stdout to the file the shell opened", { timeout: 30_000 }, async () => {
    const at = await folder("stdout");
    const script = `import(process.argv[1]).then((m) => m.writeFiles([{ path: "/dev/stdout", bytes: Buffer.from("today\\n") }]))`;
    const program = fileURLToPath(new URL("./output.ts", import.meta.url));
    // As `>> log` opens it, for this program and for the next one.
    const log = await open(join(at, "log"), "a");
    try {
      const ran = spawnSync(process.execPath, ["-e", script, program], {
        encoding: "utf8",
        stdio: ["ignore", log.fd, "pipe"],
      });
      expect([ran.status, ran.stderr]).toEqual([0, ""]);
      await log.write("after\n");
    } finally {
      await log.close();
    }
    expect(await readFile(join(at, "log"), "utf8")).toBe("today\nafter\n");
  });

  it("writes in its place a file that has a second name", async () => {
    const at = await folder("names");
    await writeFile(join(at, "orders.csv"), "yesterday");
    await link(join(at, "orders.csv"), join(at, "second.csv"));
    await writeFiles([{ path: join(at, "orders.csv"), bytes: bytes("today") }]);
    expect(await readFile(join(at, "second.csv"), "utf8")).toBe("today");
    expect((await readdir(at)).sort()).toEqual(["orders.csv", "second.csv"]);
  });

  it("writes the file that a link to nothing names", async () => {
    const at = await folder("nothing");
    await symlink("real.csv", join(at, "orders.csv"));
    await writeFiles([{ path: join(at, "orders.csv"), bytes: bytes("today") }]);
    expect(await readlink(join(at, "orders.csv"))).toBe("real.csv");
    expect(await readFile(join(at, "real.csv"), "utf8")).toBe("today");
  });

  // Nothing is refused to root.
  it.skipIf(process.getuid?.() === 0)(
    "writes in its place a file whose folder takes no new file",
    async () => {
      const at = await folder("closed");
      await writeFile(join(at, "orders.csv"), "yesterday");
      await chmod(at, 0o555);
      try {
        await writeFiles([{ path: join(at, "orders.csv"), bytes: bytes("today") }]);
        expect(await readFile(join(at, "orders.csv"), "utf8")).toBe("today");
        await expect(
          writeFiles([{ path: join(at, "new.csv"), bytes: bytes("today") }]),
        ).rejects.toThrow(`EACCES: permission denied, open '${join(at, "new.csv")}'`);
      } finally {
        await chmod(at, 0o755);
      }
    },
  );

  it("writes the file that a link leads to, and keeps the link", async () => {
    const at = await folder("link");
    await writeFile(join(at, "real.csv"), "yesterday");
    await symlink("real.csv", join(at, "orders.csv"));
    await writeFiles([{ path: join(at, "orders.csv"), bytes: bytes("today") }]);
    expect(await readlink(join(at, "orders.csv"))).toBe("real.csv");
    expect(await readFile(join(at, "real.csv"), "utf8")).toBe("today");
  });

  it.skipIf(process.getuid?.() === 0)("does not replace a file that is read-only", async () => {
    const at = await folder("read-only");
    const path = join(at, "orders.csv");
    await writeFile(path, "yesterday");
    await chmod(path, 0o444);
    await expect(writeFiles([{ path, bytes: bytes("today") }])).rejects.toThrow("EACCES");
    expect(await readFile(path, "utf8")).toBe("yesterday");
    expect(await readdir(at)).toEqual(["orders.csv"]);
  });

  it("writes in its place a file that cannot be replaced, as one mounted by itself", async () => {
    const at = await folder("mounted");
    const path = join(at, "orders.csv");
    await writeFile(path, "yesterday");
    const refuse = (code: string) => () =>
      Promise.reject(Object.assign(new Error(`${code}: refused, rename`), { code }));
    await writeFiles([{ path, bytes: bytes("today") }], refuse("EBUSY"));
    expect(await readFile(path, "utf8")).toBe("today");
    await expect(writeFiles([{ path, bytes: bytes("tomorrow") }], refuse("EIO"))).rejects.toThrow(
      "EIO",
    );
    expect(await readFile(path, "utf8")).toBe("today");
    expect(await readdir(at)).toEqual(["orders.csv"]);
  });

  it("writes to a device as it is", async () => {
    await writeFiles([{ path: "/dev/null", bytes: bytes("x") }]);
    expect((await stat("/dev/null")).isCharacterDevice()).toBe(true);
    await expect(writeFiles([{ path: "/dev/full", bytes: bytes("x") }])).rejects.toThrow("ENOSPC");
  });

  it("writes to a pipe as it is", async () => {
    const at = await folder("pipe");
    const path = join(at, "erp");
    expect(spawnSync("mkfifo", [path]).status).toBe(0);
    // Opened to read and write, so that neither side waits for the other.
    const reader = openSync(path, constants.O_RDWR);
    try {
      await writeFiles([{ path, bytes: bytes("x") }]);
      expect((await stat(path)).isFIFO()).toBe(true);
    } finally {
      closeSync(reader);
    }
  });
});

describe("the program, when there is no room for the whole output", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));

  // Starts Node.js twice, which a shared CI runner can take a while over.
  it("does not exit 0 with a part of it", { timeout: 30_000 }, async () => {
    const path = join(work, "help.txt");
    // One block of 512 bytes (1,024 for some shells), which the help is longer than.
    const limited = spawnSync(
      "sh",
      ["-c", 'ulimit -f 1; exec "$NODE" "$PROGRAM" convert --help > "$HELP"'],
      {
        encoding: "utf8",
        env: { ...process.env, NODE: process.execPath, PROGRAM: main, HELP: path },
      },
    );
    const whole = spawnSync(process.execPath, [main, "convert", "--help"], { encoding: "utf8" });
    expect(whole.stdout.length).toBeGreaterThan(1024);
    expect((await stat(path)).size).toBeLessThan(whole.stdout.length);
    expect(limited.stderr).toContain("EFBIG");
    expect(limited.status).toBe(4);
  });
});
