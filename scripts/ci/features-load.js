import http from "k6/http";
import { check } from "k6";

export const options = {
  scenarios: {
    reports: {
      executor: "shared-iterations",
      vus: 4,
      iterations: 32,
      maxDuration: "20s",
    },
  },
  thresholds: {
    checks: ["rate==1"],
    http_req_failed: ["rate==0"],
    http_req_duration: ["p(95)<1000"],
  },
};
export default function () {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(__ENV.FEATURE_ORIGIN))
    throw new Error("Expected loopback fixture");
  const result = http.get(__ENV.FEATURE_ORIGIN + __ENV.FEATURE_PATH, {
    headers: { "x-api-key": __ENV.FEATURE_KEY },
    redirects: 0,
    timeout: "3s",
  });
  check(result, {
    "authorized list": (r) =>
      r.status === 200 && Array.isArray(r.json("items")),
  });
}
