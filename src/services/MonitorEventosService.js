/**
 * WebSocket /ws/monitor: eventos em tempo real para a página /manager/websocket.
 *
 * O navegador não consegue enviar cabeçalhos num WebSocket, então o painel não usa o /ws
 * (que autentica por "apikey" e "events" no cabeçalho). Aqui a autenticação é o próprio login
 * do painel (cookie da sessão), sem chave na URL:
 *   - cliente: recebe só os eventos da própria sessão;
 *   - admin:   escolhe a sessão com ?sessao=<apikey>, ou "*" para todas.
 */
import { WebSocketServer } from "ws";
import WebSocketService from "./WebSocketService.js";

const recusar = (socket, status) => {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
};

/** Impede que outra página use o cookie do painel para abrir o monitor. */
function mesmaOrigem(req) {
  const { origin, host } = req.headers;
  if (!origin) return true;
  try {
    const origem = new URL(origin).host;
    return origem === host || origem === req.headers["x-forwarded-host"];
  } catch {
    return false;
  }
}

export function criarServidorMonitor({ sessionMiddleware }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  function tratarUpgrade(req, socket, head) {
    if (!mesmaOrigem(req)) return recusar(socket, "403 Forbidden");
    sessionMiddleware(req, {}, () => {
      const sessao = req.session;
      if (!sessao?.userId || !sessao?.modo) return recusar(socket, "401 Unauthorized");
      const url = new URL(req.url, "http://localhost");
      const apikey = sessao.modo === "admin" ? url.searchParams.get("sessao") || "*" : sessao.userId;
      wss.handleUpgrade(req, socket, head, (ws) => {
        WebSocketService.adicionarMonitor(ws, apikey);
        ws.send(JSON.stringify({ type: "welcome" }));
      });
    });
  }

  return { tratarUpgrade };
}
