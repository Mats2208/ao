// spawn.js — spawn a binary WITHOUT a shell, write stdin, capture stdout/stderr.
// Using spawn (not exec) means args are passed directly to the OS: no shell
// escaping needed, so prompts with quotes/newlines are safe as argv elements.
import { spawn } from "node:child_process";

/**
 * @param {string} bin     binary name on PATH (e.g. "claude")
 * @param {string[]} args  argv (no shell expansion)
 * @param {{ cwd?: string, stdin?: string, env?: Record<string,string>, timeoutMs?: number }} opts
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>}
 */
export function run(bin, args, opts = {}) {
  const { cwd, stdin, env, timeoutMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer = null;

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 3000);
      }, timeoutMs);
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        const e = new Error(`timeout after ${timeoutMs}ms (bin=${bin})`);
        e.code = "ETIMEDOUT";
        e.stdout = stdout;
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run a binary and throw on non-zero exit, returning captured output. */
export async function mustRun(bin, args, opts = {}) {
  const res = await run(bin, args, opts);
  if (res.code !== 0) {
    const e = new Error(`${bin} exited with code ${res.code}`);
    e.code = res.code;
    e.stdout = res.stdout;
    e.stderr = res.stderr;
    throw e;
  }
  return res;
}

/**
 * Like run(), but streams stdout line-by-line to onLine(line) as data arrives.
 * Still resolves with the full {code, stdout, stderr}. Used for live event feeds.
 */
export function runStreaming(bin, args, opts = {}, onLine = () => {}) {
  const { cwd, stdin, env, timeoutMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let buf = "";
    let timedOut = false;
    let timer = null;

    const drain = () => {
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const t = line.trim();
        if (t) {
          try { onLine(line); } catch { /* never let a parser kill the stream */ }
        }
      }
    };

    child.stdout.on("data", (d) => {
      const s = d.toString();
      stdout += s;
      buf += s;
      drain();
    });
    child.stderr.on("data", (d) => (stderr += d.toString()));

    child.stdin.end(stdin !== undefined ? stdin : "");

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 3000);
      }, timeoutMs);
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (buf.trim()) { try { onLine(buf); } catch {} } // flush trailing line
      if (timer) clearTimeout(timer);
      if (timedOut) {
        const e = new Error(`timeout after ${timeoutMs}ms (bin=${bin})`);
        e.code = "ETIMEDOUT";
        e.stdout = stdout;
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ code, stdout, stderr });
    });
  });
}

