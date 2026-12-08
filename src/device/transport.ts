import { request } from "node:http";

/**
 * How the host talks to the runner. Today: HTTP to loopback (simulator) or the CoreDevice tunnel
 * address (phone). A fallback over devicectl files and Darwin notifications can implement the
 * same interface if the tunnel proves unreliable.
 */
export interface RunnerTransport {
  readonly description: string;
  /** `callId` names this call to the runner, which reports it (and `timeoutMs`) in health while it runs. */
  call(command: string, body?: Record<string, unknown>, timeoutMs?: number, callId?: string): Promise<RunnerReply>;
  health(timeoutMs?: number): Promise<RunnerReply>;
}

export interface RunnerReply {
  status: number;
  /** The runner's JSON: `ok`, and either the result fields or `error: {code, message}`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each command has its own shape
  body: any;
  ms: number;
}

/** The runner couldn't be reached, or didn't answer in time. */
export class TransportError extends Error {
  constructor(
    message: string,
    readonly kind: "unreachable" | "timeout" | "protocol",
    /** The socket's error code (ECONNREFUSED: nothing listens on the runner's port). */
    readonly code?: string,
  ) {
    super(message);
  }
}

export class HttpTransport implements RunnerTransport {
  constructor(
    readonly host: string,
    readonly port: number,
    private readonly token: string,
  ) {}

  get description() {
    return `http://${this.host.includes(":") ? `[${this.host}]` : this.host}:${this.port}`;
  }

  health(timeoutMs = 5_000) {
    return this.send("GET", "health", undefined, timeoutMs);
  }

  call(command: string, body: Record<string, unknown> = {}, timeoutMs = 120_000, callId?: string) {
    return this.send("POST", command, body, timeoutMs, callId);
  }

  /** For tests of the runner's own refusals: the same request with another token, or none. */
  withToken(token: string | null): HttpTransport {
    return new HttpTransport(this.host, this.port, token ?? "");
  }

  private send(method: string, command: string, body: Record<string, unknown> | undefined, timeoutMs: number, callId?: string): Promise<RunnerReply> {
    const started = Date.now();
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { Connection: "close" };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      if (callId) {
        headers["X-DuoBridge-Call"] = callId;
        headers["X-DuoBridge-Limit-Ms"] = timeoutMs;
      }
      if (payload) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = payload.length;
      }
      const req = request(
        { host: this.host, port: this.port, path: `/v1/${command}`, method, headers, family: this.host.includes(":") ? 6 : 4 },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            try {
              resolve({ status: res.statusCode ?? 0, body: JSON.parse(text), ms: Date.now() - started });
            } catch {
              reject(new TransportError(`The runner answered ${res.statusCode} with something that isn't JSON.`, "protocol"));
            }
          });
          res.on("error", (e: NodeJS.ErrnoException) => reject(new TransportError(e.message, "unreachable", e.code)));
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new TransportError(`No answer from the runner in ${timeoutMs} ms.`, "timeout")));
      req.on("error", (e: NodeJS.ErrnoException) => reject(e instanceof TransportError ? e : new TransportError(e.message, "unreachable", e.code)));
      if (payload) req.write(payload);
      req.end();
    });
  }
}
