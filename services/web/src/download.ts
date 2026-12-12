/**
 * A file name to save under: the last part of the name a partner or the ERP gave, without control
 * characters, separators or leading dots, so that it names one ordinary file of the folder the
 * user chooses.
 */
export function safeFileName(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? "";
  const clean = last
    // Characters that change the direction or hide: they can disguise an extension.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  const bounded = [...clean].slice(0, 200).join("");
  // A name Windows keeps for a device is not a file of the folder.
  // Windows also reads "CON .txt" as the device: spaces before the extension are ignored.
  return /^(con|prn|aux|nul|com\d|lpt\d)\s*(\..*)?$/i.test(bounded)
    ? `_${bounded}`
    : bounded || "file";
}

/** Saves bytes the page already holds as a file of this name, through a link the browser follows. */
export function saveBytes(bytes: Uint8Array<ArrayBuffer>, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = safeFileName(name);
  link.click();
  // Later: some browsers cancel a download whose URL is revoked at once.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
