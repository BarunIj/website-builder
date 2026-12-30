import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  type AuthGuardConfig,
  authenticateAndAuthorize,
  hasRequiredRole,
  sha256Hex,
  type VerifiedPrincipal,
} from "../auth/prod_auth_guard";
import type { FeatureModule, ModuleRegistry } from "./module_registry";
import type { TenantRateLimiter } from "./runtime_primitives";

interface Watch {
  module: FeatureModule;
  id: string;
  principal: VerifiedPrincipal;
  hash: string;
  version: number;
}

/** Only version hints travel on the socket. Fetch source through the authorized REST endpoint. */
export function attachRevisions(
  server: Server,
  registry: ModuleRegistry,
  auth: AuthGuardConfig,
  limiter: TenantRateLimiter,
) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    perMessageDeflate: false,
  });
  const active = new Map<WebSocket, Watch>();
  // Cache only for one notification, so two sockets sharing an API key never
  // cause two separate SQL queries for the same point-in-time decision.
  function broadcast() {
    const lookups = new Map<
      string,
      ReturnType<typeof auth.apiKeyRepo.findActiveByKeyHash>
    >();
    const revisions = new Map<
      string,
      ReturnType<NonNullable<FeatureModule["revision"]>>
    >();
    return async function sync(ws: WebSocket, watch: Watch) {
      try {
        const { module, id, principal, hash } = watch;
        if (!lookups.has(hash))
          lookups.set(hash, auth.apiKeyRepo.findActiveByKeyHash(hash));
        const key = await lookups.get(hash);
        const now = auth.nowMs?.() ?? Date.now();
        if (ws.readyState !== WebSocket.OPEN || active.get(ws) !== watch)
          return;
        if (
          !key ||
          key.revokedAt !== null ||
          (key.expiresAt !== null && key.expiresAt <= now) ||
          key.tenantId !== principal.tenantId ||
          key.actorId !== principal.actorId ||
          key.keyId !== principal.keyId ||
          !hasRequiredRole(
            { ...principal, roles: key.roles },
            module.role("GET"),
          )
        )
          return ws.close(1008);
        const identity = JSON.stringify([
          module.prefixes[0],
          principal.tenantId,
          id,
        ]);
        if (!revisions.has(identity))
          revisions.set(
            identity,
            module.revision?.(principal.tenantId, id) ?? null,
          );
        const marker = revisions.get(identity);
        if (!marker) return ws.close(1008);
        if (marker.version <= watch.version) return;
        if (ws.bufferedAmount > 65536) return ws.terminate();
        watch.version = marker.version;
        ws.send(Buffer.from(JSON.stringify({ id, ...marker })));
      } catch {
        ws.close(1011);
      }
    };
  }
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    try {
      const { host, origin } = req.headers;
      if (
        !host ||
        !origin ||
        !(origin === "http://" + host || origin === "https://" + host) ||
        req.headers.authorization ||
        req.headers["x-api-key"] ||
        wss.clients.size >= 512
      )
        return socket.destroy();
      const { module, path } = registry.resolve(req.url ?? "");
      const match = /^\/([\w-]{1,128})\/watch$/.exec(path);
      if (!match || !module.revision) return socket.destroy();
      const id = match[1];
      wss.handleUpgrade(req, socket, head, (ws) => {
        const timer = setTimeout(() => ws.terminate(), 5000).unref();
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          clearTimeout(timer);
          active.delete(ws);
        });
        ws.once("message", async (data, binary) => {
          ws.on("message", () => ws.close(1008));
          try {
            if (!binary || !Buffer.isBuffer(data)) return ws.close(1008);
            const token = data.toString("utf8");
            const guard = await authenticateAndAuthorize(
              { headers: { ...req.headers, "x-api-key": token } },
              auth,
              { requiredRole: module.role("GET") },
            );
            if (!guard.ok || ws.readyState !== WebSocket.OPEN)
              return ws.close(1008);
            const { principal } = guard;
            if (
              !limiter.consume(principal.tenantId).allowed ||
              Array.from(active.values()).filter(
                (w) => w.principal.tenantId === principal.tenantId,
              ).length >= 128
            )
              return ws.close(1008);
            const watch = {
              module,
              id,
              principal,
              hash: sha256Hex(token),
              version: 0,
            };
            clearTimeout(timer);
            active.set(ws, watch);
            await broadcast()(ws, watch);
          } catch {
            ws.close(1008);
          }
        });
      });
    } catch {
      socket.destroy();
    }
  });
  const heartbeat = setInterval(() => {
    const sync = broadcast();
    for (const [ws, w] of active) void sync(ws, w);
  }, 5000).unref();
  // Upgraded sockets can keep the HTTP server open past its normal close event.
  const close = server.close.bind(server);
  server.close = (callback) => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return close(callback);
  };
  return (module: FeatureModule, tenant: string, path: string) => {
    if (!module.revision) return;
    const sync = broadcast();
    for (const [ws, w] of active)
      if (
        w.module === module &&
        w.principal.tenantId === tenant &&
        path === "/" + w.id
      )
        void sync(ws, w);
  };
}
