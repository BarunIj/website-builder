import * as React from "react";

interface Item {
  id: string;
  version: number;
  status: string;
  payload: unknown;
}
interface ActionProps {
  disabled: boolean;
  run: (
    method?: string,
    path?: string,
    item?: Item,
    body?: Record<string, unknown>,
  ) => void;
}
export interface FeatureControls {
  Toolbar?: React.ComponentType<ActionProps>;
  RowControls?: React.ComponentType<
    ActionProps & { item: Item; watchUrl: string; apiKey: string }
  >;
  deleteLabel?: string;
  canUpdate?: (item: Item) => boolean;
}
interface Props {
  feature: FeatureControls & {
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
  const [session, setSession] = React.useState("");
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
    setSession("");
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
                ...(action ?? JSON.parse(patch)),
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
      if (
        response.ok &&
        response.body &&
        response.headers.get("content-type")?.startsWith("text/event-stream")
      ) {
        const reader = response.body
          .pipeThrough(new TextDecoderStream())
          .getReader();
        key.current = crypto.randomUUID();
        for (;;) {
          const chunk = await reader.read();
          if (controller.signal.aborted || chunk.done) return;
          setResult((prev) => (prev + chunk.value).slice(-65536));
        }
      }
      const data = (await response.json()) as {
        url?: string;
        draft?: unknown;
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
      if (data.draft !== undefined) {
        setInput(JSON.stringify(data.draft, null, 2));
        key.current = crypto.randomUUID();
        setResult(JSON.stringify(data, null, 2));
        return;
      }
      if (
        data.url &&
        /^https:\/\/(?:billing|checkout)\.stripe\.com\//.test(data.url)
      ) {
        setSession(data.url);
        key.current = crypto.randomUUID();
        return;
      }
      if (method === "GET" && path) {
        setResult(JSON.stringify(data, null, 2));
        return;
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
      {feature.Toolbar && <feature.Toolbar disabled={disabled} run={run} />}
      {session && (
        <a href={session} target="_blank" rel="noreferrer">
          Continue securely
        </a>
      )}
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
      {items.some((item) => feature.canUpdate?.(item) ?? true) && (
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
          <details>
            <summary>Inspect {item.id}</summary>
            <pre>{JSON.stringify(item.payload, null, 2)}</pre>
          </details>
          {(feature.canUpdate?.(item) ?? true) && (
            <button
              disabled={disabled}
              onClick={() => run("PATCH", "/" + item.id, item)}
            >
              Update
            </button>
          )}
          <button
            disabled={disabled}
            onClick={() => run("DELETE", "/" + item.id, item)}
          >
            {feature.deleteLabel ?? "Delete"}
          </button>
          {feature.RowControls && (
            <feature.RowControls
              disabled={disabled}
              run={run}
              item={item}
              watchUrl={base + feature.endpoint + "/" + item.id + "/watch"}
              apiKey={token.trim()}
            />
          )}
        </article>
      ))}
    </section>
  );
}
