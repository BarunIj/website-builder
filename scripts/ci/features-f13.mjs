import { randomBytes } from "node:crypto";
export function setup(env) {
  Object.assign(env, {
    WORKFLOW_RECEIVER: "https://workflows.example.com/hook",
    WORKFLOW_SIGNING_SECRET: randomBytes(32).toString("hex"),
  });
}
