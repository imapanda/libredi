import { safeFileName } from "../../download.ts";

/*
 * Where the editor reads and writes a mapping. The API does not store mappings yet (#288): today
 * a file of this device is opened and the result downloaded. The page only knows this
 * interface, so that a store backed by the API replaces the local one without touching it.
 */

export interface MappingFile {
  readonly name: string;
  readonly text: string;
}

export interface MappingStore {
  /** Asks for a mapping to open; undefined when the person gives none. */
  open(): Promise<MappingFile | undefined>;
  /** Keeps the mapping. */
  save(file: MappingFile): Promise<void>;
}

/** Opens a file chosen on this device, and saves by downloading the file. */
export function localFileStore(): MappingStore {
  return {
    open() {
      return new Promise((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".yaml,.yml,application/yaml,text/yaml";
        input.addEventListener("change", () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(undefined);
            return;
          }
          file.text().then((text) => resolve({ name: file.name, text }), reject);
        });
        input.addEventListener("cancel", () => resolve(undefined));
        input.click();
      });
    },
    async save({ name, text }) {
      const url = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = safeFileName(name);
        link.click();
      } finally {
        // After the click has started the download.
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    },
  };
}
