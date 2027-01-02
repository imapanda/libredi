import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";
import { applyTheme, savedTheme } from "./theme.tsx";
import { installTrustedTypes } from "./trusted-types.ts";

// Before anything starts a worker.
installTrustedTypes();

// Before the first render, so that the sign-in page has the saved theme too.
applyTheme(savedTheme());

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
