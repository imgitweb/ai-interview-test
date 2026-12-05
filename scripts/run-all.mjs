import { spawn } from "node:child_process";
import path from "node:path";

const mode = process.argv[2] === "dev" ? "dev" : "start";

const services = [
  { name: "api", script: `${mode}:api`, color: "\x1b[36m" },
  { name: "worker", script: `${mode}:worker`, color: "\x1b[33m" },
  { name: "agent", script: `${mode}:agent`, color: "\x1b[35m" },
];

const resetColor = "\x1b[0m";

// Ensure WindowsPowerShell is on PATH so @livekit/agents pidusage does not fail with ENOENT.
const env = { ...process.env };
if (process.platform === "win32") {
  const psDir = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0"
  );
  const currentPath = env.PATH || env.Path || "";
  if (!currentPath.toLowerCase().includes(psDir.toLowerCase())) {
    env.PATH = `${currentPath}${path.delimiter}${psDir}`;
  }
}

const children = [];
let shuttingDown = false;

function prefixStream(stream, prefix) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length > 0) {
        process.stdout.write(`${prefix} ${line}\n`);
      }
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      process.stdout.write(`${prefix} ${buffer}\n`);
    }
  });
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of children) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }

  setTimeout(() => process.exit(exitCode), 500);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

for (const svc of services) {
  const prefix = `${svc.color}[${svc.name}]${resetColor}`;
  const child = spawn("npm", ["run", svc.script], {
    env,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  children.push(child);
  prefixStream(child.stdout, prefix);
  prefixStream(child.stderr, prefix);

  child.on("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(
        `${prefix} exited (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
      shutdown(code ?? 1);
    }
  });
}
