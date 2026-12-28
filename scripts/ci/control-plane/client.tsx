import React from "react";
import { createRoot } from "react-dom/client";
import { ProdControlPlanePage } from "../../../src/pages/prod-control-plane";
declare const availableFeatures: import("../../../src/pages/prod-control-plane").Batch1FeatureKey[];
const app = document.getElementById("app");
if (!app) throw new Error("Missing control plane mount");
createRoot(app).render(
  <ProdControlPlanePage availableFeatures={availableFeatures} />,
);
