import "./polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/registry/foundation.css";
import "./style.css";
import App from "./app";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
