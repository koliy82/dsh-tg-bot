// Restrictive reverse proxy for the Telegram Mini App tunnel.
//
// The Mini App page and its JSON API live under /api/telegram-notify/app; the
// rest of the DSH web surface must never be exposed to the public tunnel. This
// proxy forwards only that prefix and answers 404 for everything else.
//
//   node tools/miniapp-proxy.mjs <dsh-port> [listen-port]
//
// Run it on loopback and point cloudflared/ngrok at the listen port.
import http from "node:http";

const targetPort = Number(process.argv[2] || 0);
const listenPort = Number(process.argv[3] || 8787);
const PREFIX = "/api/telegram-notify/app";

if (!Number.isInteger(targetPort) || targetPort <= 0) {
  console.error("usage: node tools/miniapp-proxy.mjs <dsh-port> [listen-port]");
  process.exit(1);
}

const server = http.createServer((request, response) => {
  const url = String(request.url || "/");
  const allowed = url === PREFIX || url.startsWith(`${PREFIX}/`) || url.startsWith(`${PREFIX}?`);
  if (!allowed) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
    return;
  }
  const upstream = http.request({
    host: "127.0.0.1",
    port: targetPort,
    method: request.method,
    path: url,
    headers: { ...request.headers, host: `127.0.0.1:${targetPort}` }
  }, (answer) => {
    response.writeHead(answer.statusCode || 502, answer.headers);
    answer.pipe(response);
  });
  upstream.on("error", (error) => {
    response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    response.end(`upstream error: ${error.message}`);
  });
  request.pipe(upstream);
});

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`mini app proxy: http://127.0.0.1:${listenPort} -> 127.0.0.1:${targetPort} (only ${PREFIX})`);
});
