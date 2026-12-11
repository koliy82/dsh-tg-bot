// Cloudflare quick-tunnel manager for the Telegram Mini App.
//
// Quick tunnels hand out a fresh random `*.trycloudflare.com` host on every
// start, so the plugin has to own the process: it spawns cloudflared, reads the
// host from the log, publishes it through onUrl (the plugin then updates the
// bot menu button) and restarts the process when it exits.
//
// `spawnImpl` is injectable so the tests can drive fake children without a real
// cloudflared binary or network.
import { spawn } from "node:child_process";

/** Matches the host line cloudflared prints once the tunnel is up. */
const URL_PATTERN = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
/** restart delays grow from 5s to 60s while the tunnel keeps failing. */
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60000;

export function tunnelUrlOf(line) {
  const match = String(line || "").match(URL_PATTERN);
  return match ? `https://${match[1]}` : "";
}

/**
 * @param {object} options
 * @param {Function} [options.spawnImpl] child_process.spawn-compatible factory
 * @param {Function} [options.log] logger(level, message)
 * @param {Function} [options.onUrl] called with the new public URL
 * @param {Function} [options.onState] called on every meaningful state change
 */
export function createTunnelManager(options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const log = options.log || (() => {});
  const onUrl = options.onUrl || (() => {});
  const onState = options.onState || (() => {});
  let child = null;
  let binary = "";
  let target = "";
  let currentUrl = "";
  let lastError = "";
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;
  let stopping = false;

  function stateSnapshot() {
    return {
      running: child !== null,
      url: currentUrl,
      error: lastError
    };
  }

  function emitState() {
    try { onState(stateSnapshot()); } catch {}
  }

  function scheduleRetry() {
    if (stopping || child !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(RETRY_MAX_MS, Math.round(retryDelay * 1.7));
    log("warn", "cloudflared restart in %sms (%s)", String(delay), lastError || "no tunnel");
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      launch();
    }, delay);
    retryTimer.unref?.();
  }

  function consume(text) {
    const found = tunnelUrlOf(text);
    if (found === "" || found === currentUrl) return;
    currentUrl = found;
    lastError = "";
    retryDelay = RETRY_MIN_MS;
    log("info", "cloudflared tunnel is up: %s", found);
    emitState();
    try { onUrl(found); } catch (error) { log("warn", "tunnel url handler failed: %s", String(error && error.message ? error.message : error)); }
  }

  function launch() {
    if (stopping || child !== null || binary === "") return;
    let proc;
    try {
      proc = spawnImpl(binary, [
        "tunnel",
        "--url", target,
        "--no-autoupdate",
        "--protocol", "http2",
        "--edge-ip-version", "4"
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      lastError = String(error && error.message ? error.message : error);
      scheduleRetry();
      return;
    }
    child = proc;
    lastError = "";
    emitState();
    let buffer = "";
    const onChunk = (chunk) => {
      buffer += String(chunk);
      // cloudflared may write partial lines; keep the tail that has no newline.
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) consume(line);
      if (buffer.length > 8192) buffer = "";
    };
    proc.stdout?.on?.("data", onChunk);
    proc.stderr?.on?.("data", onChunk);
    proc.on?.("error", (error) => {
      lastError = String(error && error.message ? error.message : error);
    });
    proc.on?.("exit", (code, signal) => {
      if (child === proc) child = null;
      if (stopping) {
        emitState();
        return;
      }
      currentUrl = "";
      lastError = `cloudflared exited (${code !== null && code !== undefined ? code : signal || "unknown"})`;
      emitState();
      scheduleRetry();
    });
  }

  return {
    /** Start (or keep) the tunnel for one binary and http origin. */
    start(binaryPath, httpTarget) {
      const nextBinary = String(binaryPath || "");
      const nextTarget = String(httpTarget || "");
      if (nextBinary === "" || nextTarget === "") {
        lastError = "cloudflared binary or tunnel target is not configured";
        return stateSnapshot();
      }
      if (child !== null && nextBinary === binary && nextTarget === target) return stateSnapshot();
      this.stop();
      stopping = false;
      binary = nextBinary;
      target = nextTarget;
      retryDelay = RETRY_MIN_MS;
      log("info", "starting cloudflared %s -> %s", binary, target);
      launch();
      return stateSnapshot();
    },
    stop() {
      stopping = true;
      clearTimeout(retryTimer);
      retryTimer = null;
      const proc = child;
      child = null;
      currentUrl = "";
      if (proc) {
        try { proc.kill(); } catch {}
      }
      emitState();
    },
    state() {
      return stateSnapshot();
    }
  };
}
