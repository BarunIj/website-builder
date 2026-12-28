import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { HttpError } from "../../src/server/prod/module_registry";
const busy = () =>
  new HttpError(409, "PREVIEW_BUSY", "Preview unavailable or port in use");
export class PreviewPool {
  private sessions = new Map<
    string,
    { proc: ChildProcess; url?: string; pending: boolean }
  >();
  constructor(private timeout = 3000) {}
  stop(key: string) {
    const session = this.sessions.get(key);
    if (session) {
      this.sessions.delete(key);
      session.proc.kill();
    }
  }
  async send(
    key: string,
    port: number,
    mode: "start" | "reload",
    source: string,
  ) {
    let session = this.sessions.get(key);
    if (mode === "start") {
      if (session || this.sessions.size >= 8) throw busy();
      const proc = fork(resolve("core/live/preview_worker.cjs"), [], {
        env: {},
        execArgv: [
          "--permission",
          "--allow-fs-read=" + resolve("core/live/preview_worker.cjs"),
          "--max-old-space-size=48",
        ],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      session = { proc, pending: false };
      this.sessions.set(key, session);
      proc.once("exit", () => {
        if (this.sessions.get(key) === session) this.sessions.delete(key);
      });
    }
    if (!session || session.pending) throw busy();
    const { proc } = session;
    session.pending = true;
    const revision = randomUUID();
    try {
      const response = await new Promise<{ url?: string; revision?: string }>(
        (resolve, reject) => {
          const clear = () => {
            clearTimeout(timer);
            proc.off("error", failed);
            proc.off("exit", failed);
            proc.off("message", received);
          };
          const failed = () => {
            clear();
            reject(busy());
          };
          const received = (m: {
            url?: string;
            revision?: string;
            error?: string;
          }) => {
            clear();
            if (
              m.error ||
              (mode === "start" ? !m.url : m.revision !== revision)
            )
              reject(busy());
            else resolve(m);
          };
          const timer = setTimeout(() => {
            clear();
            reject(
              new HttpError(504, "PREVIEW_TIMEOUT", "Preview did not start"),
            );
          }, this.timeout);
          proc.once("error", failed);
          proc.once("exit", failed);
          proc.once("message", received);
          proc.send({ port, source, mode, revision }, (err) => {
            if (err) failed();
          });
        },
      );
      if (response.url) session.url = response.url;
      return session.url!;
    } catch (error) {
      this.stop(key);
      throw error;
    } finally {
      session.pending = false;
    }
  }
}
