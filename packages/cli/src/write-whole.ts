import { rename, writeFile } from "node:fs/promises";

/** Writes a file whole or not at all: a reader never finds half of it. */
export async function writeWhole(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}
