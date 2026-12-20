import { createRoute } from "@tanstack/react-router";
import { rootRoute } from "./root";
import ProdControlPlanePage from "../pages/prod-control-plane";

export const prodControlPlaneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prod-control-plane",
  component: ProdControlPlanePage,
});
