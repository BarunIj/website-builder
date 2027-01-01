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
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(__ENV.F15_ORIGIN))
    throw new Error("Expected loopback fixture");
  const result = http.get(__ENV.F15_ORIGIN + "/api/v2/website_builder/f15", {
    headers: { "x-api-key": __ENV.F15_KEY },
    redirects: 0,
    timeout: "3s",
  });
  check(result, {
    "authorized list": (r) =>
      r.status === 200 && Array.isArray(r.json("items")),
  });
}
