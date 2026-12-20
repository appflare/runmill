import React from "react";
import ReactDOM from "react-dom/client";
// First, so the CSP nonce is in place before anything renders.
import "./lib/style-nonce";
import { App } from "./app";
import "./styles/globals.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
