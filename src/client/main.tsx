import { clientLink } from "@/client/install";
import React from "react";
import ReactDOM from "react-dom/client";
import { ClientApp } from "@/client/client-app";
import "@/styles/app.css";

clientLink.start();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ClientApp link={clientLink} />
  </React.StrictMode>,
);
