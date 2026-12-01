import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

/**
 * Node.js 26 has its own `localStorage` and `sessionStorage` globals, which are undefined unless
 * Node is given a storage file; they hide the ones of jsdom. Use jsdom's, as a browser would.
 */
const dom = (
  globalThis as { jsdom?: { window: { localStorage: Storage; sessionStorage: Storage } } }
).jsdom;
for (const name of ["localStorage", "sessionStorage"] as const) {
  let usable = false;
  try {
    usable = globalThis[name] !== undefined && globalThis[name] !== null;
  } catch {
    usable = false;
  }
  if (!usable && dom !== undefined) {
    Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true });
  }
}

afterEach(() => {
  // The tests of the server run without a DOM, and so without web storage.
  if (typeof document === "undefined") return;
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});
