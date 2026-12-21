import React from "react";
import ReactDOM from "react-dom/client";
// First, so the CSP nonce is in place before anything renders.
import "./lib/style-nonce";
import { App } from "./app";
import { authBoot, captureSignInLink } from "./lib/api";
import "./styles/globals.css";

// Before the router renders: it would redirect `/login` away, and with it
// the sign-in link in the fragment.
captureSignInLink();
void authBoot();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
