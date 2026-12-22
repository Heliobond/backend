import { spawn } from "child_process";
import net from "net";
import path from "path";

const repoRoot = path.resolve(__dirname, "../..");

/**
 * Minimal in-process PostgreSQL wire-protocol v3 server that completes startup
 * and responds to Simple (`Q`) and Extended (`S`) queries without requiring an
 * external PostgreSQL instance in CI.
 */
function startFakePostgresServer(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let started = false;

      socket.on("data", (chunk: Buffer | string) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buf = Buffer.concat([buf, data]);
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          const code = buf.readInt32BE(4);
          if (code === 80877103) {
            // SSLRequest -> decline SSL
            buf = buf.subarray(8);
            socket.write(Buffer.from("N"));
            return;
          }
          if (buf.length < len) return;
          buf = buf.subarray(len);
          started = true;
          // AuthenticationOk + ReadyForQuery ('I')
          const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
          const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
          socket.write(Buffer.concat([authOk, ready]));
          return;
        }

        while (buf.length >= 5) {
          const type = String.fromCharCode(buf[0]);
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) break;
          buf = buf.subarray(1 + len);

          if (type === "Q" || type === "S") {
            const cmdTag = Buffer.from("SELECT 1\0");
            const cmdComplete = Buffer.alloc(5 + cmdTag.length);
            cmdComplete[0] = 0x43; // CommandComplete
            cmdComplete.writeInt32BE(4 + cmdTag.length, 1);
            cmdTag.copy(cmdComplete, 5);
            const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
            const extendedPrefix =
              type === "S"
                ? Buffer.from([
                    0x31,
                    0,
                    0,
                    0,
                    4, // ParseComplete
                    0x32,
                    0,
                    0,
                    0,
                    4, // BindComplete
                    0x6e,
                    0,
                    0,
                    0,
                    4, // NoData
                  ])
                : Buffer.alloc(0);
            socket.write(Buffer.concat([extendedPrefix, cmdComplete, ready]));
          } else if (type === "X") {
            socket.end();
          }
        }
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP address for fake Postgres server"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function runInNode(
  env: Record<string, string>,
  script: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", script], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("OpenTelemetry PostgreSQL query tracing (#1231)", () => {
  let fakePg: { server: net.Server; port: number } | null = null;

  beforeEach(async () => {
    fakePg = await startFakePostgresServer();
  });

  afterEach(async () => {
    if (fakePg) {
      await new Promise<void>((resolve) => fakePg!.server.close(() => resolve()));
      fakePg = null;
    }
  });

  it("emits PostgreSQL spans for a real db pool query and excludes parameters and credentials", async () => {
    const secretParam = "secret-bound-parameter-value";
    const secretPassword = "super-secret-db-password";

    // Run in a real Node child process so Node's Module._load (and therefore
    // OpenTelemetry's require-in-the-middle hooks) executes faithfully rather
    // than Jest's custom module loader. Importing ./src/lib/db BEFORE calling
    // initApm() mirrors the real src/index.ts startup order.
    const script = `
      const { InMemorySpanExporter, SimpleSpanProcessor } = require("@opentelemetry/sdk-trace-base");
      const { pool } = require("./src/lib/db");
      const { initApm, shutdownApm } = require("./src/lib/apm");

      (async () => {
        const exporter = new InMemorySpanExporter();
        const processor = new SimpleSpanProcessor(exporter);
        await initApm({
          spanProcessors: [processor],
          registerSignalHandlers: false,
          autoDetectResources: false,
        });

        await pool.query("SELECT $1::text AS greeting", [${JSON.stringify(secretParam)}]);
        await pool.end();
        await processor.forceFlush();

        const payload = exporter.getFinishedSpans().map((span) => ({
          name: span.name,
          attributes: span.attributes,
        }));
        process.stdout.write("OTEL_SPANS=" + JSON.stringify(payload) + "\\n");
        await shutdownApm();
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const result = await runInNode(
      {
        APM_PROVIDER: "opentelemetry",
        DB_HOST: "127.0.0.1",
        DB_PORT: String(fakePg!.port),
        DB_NAME: "heliobond_trace_test",
        DB_USER: "trace_user",
        DB_PASSWORD: secretPassword,
      },
      script,
    );

    expect({ status: result.status, stderr: result.stderr }).toEqual({
      status: 0,
      stderr: "",
    });

    const markerLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith("OTEL_SPANS="));
    expect(markerLine).toBeDefined();

    const spans = JSON.parse(markerLine!.slice("OTEL_SPANS=".length)) as Array<{
      name: string;
      attributes: Record<string, unknown>;
    }>;

    const querySpan = spans.find((span) => span.name.startsWith("pg.query"));
    expect(querySpan).toBeDefined();
    expect(querySpan!.attributes["db.system.name"]).toBe("postgresql");
    expect(querySpan!.attributes["db.namespace"]).toBe("heliobond_trace_test");
    expect(querySpan!.attributes["db.query.text"]).toBe("SELECT $1::text AS greeting");

    // Ensure neither bound query parameters nor DB credentials leak into any span.
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain(secretParam);
    expect(serialized).not.toContain(secretPassword);
    expect(serialized).not.toContain("db.postgresql.values");
  }, 60_000);
});
