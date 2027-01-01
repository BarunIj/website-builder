export const tenant = "one";
export function setup(env) {
  Object.assign(env, { R22_MODE: "local" });
}
