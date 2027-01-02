import { FilesystemArchive } from "@libredi/archive";
import type { Archive } from "../pipeline/ports.ts";

/** The archive of #229 on the shared folder, as the pipeline's port. */
export async function folderArchive(root: string): Promise<Archive> {
  const archive = await FilesystemArchive.open(root);
  return {
    async put(bytes) {
      return (await archive.put(bytes)).sha256;
    },
    get: (sha256) => archive.get(sha256),
    has: (sha256) => archive.has(sha256),
    size: async (sha256) => (await archive.stat(sha256))?.size,
  };
}
