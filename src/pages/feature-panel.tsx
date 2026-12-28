import * as React from "react";

interface Item {
  id: string;
  version: number;
  status: string;
  payload: unknown;
}
interface Props {
  feature: {
    code: string;
    label: string;
    endpoint: string;
    defaultPayload: () => Record<string, unknown>;
  };
  base: string;
  initialKey: string;
  send: typeof fetch;
}
export function FeaturePanel({ feature, base, send, initialKey }: Props) {
  const [source, setSource] = React.useState("<h1>Hello</h1>");
  const [token, setToken] = React.useState(initialKey);
  const [input, setInput] = React.useState(() =>
    JSON.stringify(feature.defaultPayload(), null, 2),
  );
  const [patch, setPatch] = React.useState("{}");
  const [items, setItems] = React.useState<Item[]>([]);
  const [result, setResult] = React.useState("");
  const [error, setError] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const request = React.useRef<AbortController | null>(null);
  const retry = React.useRef<(() => void) | null>(null);
  const key = React.useRef(crypto.randomUUID());
  const cancel = React.useCallback(() => {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setError("");
    retry.current = null;
  }, []);
  React.useEffect(() => () => request.current?.abort(), []);
  const reset = () => {
    cancel();
    setResult("");
    setItems([]);
    key.current = crypto.randomUUID();
  };
  function run(
    method = "GET",
    path = "",
    record?: Item,
    action?: Record<string, unknown>,
  ) {
    cancel();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setResult("");
    const execute = async () => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-api-key": token.trim(),
      };
      if (method === "POST") headers["Idempotency-Key"] = key.current;
      if (method === "DELETE" && record)
        headers["If-Match"] = '"' + record.version + '"';
      const body =
        method === "POST"
          ? JSON.stringify(action ?? JSON.parse(input))
          : method === "PATCH"
            ? JSON.stringify({
                ...JSON.parse(patch),
                expectedVersion: record?.version,
              })
            : undefined;
      const response = await send(base + feature.endpoint + path, {
        headers,
        body,
        method,
        signal: controller.signal,
        redirect: "error",
      });
      const data = (await response.json()) as {
        items?: Item[];
        error?: { message?: string };
      };
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) setItems([]);
        throw new Error(
          data.error?.message ?? "Request failed (" + response.status + ")",
        );
      }
      if (method === "GET") {
        setItems(data.items ?? []);
      } else {
        if (method === "POST") key.current = crypto.randomUUID();
        run();
        setResult(JSON.stringify(data, null, 2));
      }
    };
    void execute()
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          e instanceof SyntaxError
            ? "Check the JSON syntax."
            : e instanceof Error
              ? e.message
              : "Request failed",
        );
        retry.current = () => run(method, path, record, action);
      })
      .finally(() => {
        if (request.current === controller) setPending(false);
      });
  }
  const disabled = pending || !token.trim();
  return (
    <section aria-label={feature.label}>
      <label>
        API key
        <input
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => {
            reset();
            setToken(e.target.value);
          }}
        />
      </label>
      <label>
        {feature.label} request
        <textarea
          rows={10}
          value={input}
          onChange={(e) => {
            cancel();
            setInput(e.target.value);
            key.current = crypto.randomUUID();
          }}
        />
      </label>
      <button disabled={disabled} onClick={() => run("POST")}>
        Create {feature.code}
      </button>
      <button disabled={disabled} onClick={() => run()}>
        Refresh
      </button>
      {pending && (
        <>
          <span role="status">Loading…</span>
          <button onClick={cancel}>Cancel</button>
        </>
      )}
      {error && (
        <div role="alert">
          {error} <button onClick={() => retry.current?.()}>Retry</button>
        </div>
      )}
      {result && <pre aria-label="Last result">{result}</pre>}
      {!pending && !error && items.length === 0 && <p>No records loaded.</p>}
      {items.length > 0 && (
        <label>
          Update fields (JSON)
          <textarea
            value={patch}
            onChange={(e) => {
              cancel();
              setPatch(e.target.value);
            }}
          />
        </label>
      )}
      {items.map((item) => (
        <article key={item.id}>
          <h2>
            {item.status} · v{item.version}
          </h2>
          {feature.code === "R36-F05" && (
            <>
              <label>
                index.html
                <textarea
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                />
              </label>
              {["start", "reload", "stop"].map((op) => (
                <button
                  key={op}
                  disabled={disabled}
                  onClick={() =>
                    run("POST", "/" + item.id + "/" + op, item, {
                      expectedVersion: item.version,
                      ...(op === "stop" ? {} : { source }),
                    })
                  }
                >
                  {op} preview
                </button>
              ))}
            </>
          )}
          <details>
            <summary>Inspect {item.id}</summary>
            <pre>{JSON.stringify(item.payload, null, 2)}</pre>
          </details>
          <button
            disabled={disabled}
            onClick={() => run("PATCH", "/" + item.id, item)}
          >
            Update
          </button>
          <button
            disabled={disabled}
            onClick={() => run("DELETE", "/" + item.id, item)}
          >
            {feature.code === "R36-F09" ? "Revoke" : "Delete"}
          </button>
          {feature.code === "R36-F12" &&
            ["approve", "reject"].map((decision) => (
              <button
                key={decision}
                disabled={disabled}
                onClick={() =>
                  run("POST", "/" + item.id + "/approve", item, {
                    decision,
                    expectedVersion: item.version,
                  })
                }
              >
                {decision}
              </button>
            ))}
        </article>
      ))}
    </section>
  );
}
