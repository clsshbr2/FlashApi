process.on("uncaughtException", (err) => {
  logger.error("❌ Erro global (uncaughtException):", err);
});
process.on("unhandledRejection", (reason) => {
  logger.error("❌ Rejeição não tratada (unhandledRejection):", reason instanceof Error ? reason : { motivo: String(reason) });
});

import express from "express";
import cors from "cors";
import helmet from "helmet";
import swaggerJsDoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";
import http from "http";
import { WebSocketServer } from "ws";
import fs from "fs";
import session from "express-session";
import { RedisStore } from "connect-redis";
import redis from "./src/services/redis.js";

import config from "./src/config/env.js";
import { sincronizarStatusSessoes } from "./src/services/EventService.js";
import WebhookService from "./src/services/WebhookService.js";
import WebSocketService from "./src/services/WebSocketService.js";
import { criarServidorMonitor } from "./src/services/MonitorEventosService.js";
import { criarServidorChamadas } from "./src/services/ChamadaAoVivoService.js";

import logger from "./src/utils/logger.js";

// Import routes
import sessionRoutes from "./src/routes/session.js";
import chatRoutes from "./src/routes/chat.js";
import contactRoutes from "./src/routes/contact.js";
import groupRoutes from "./src/routes/group.js";
import profileRoutes from "./src/routes/profile.js";
import privacyRoutes from "./src/routes/privacy.js";
import channelRoutes from "./src/routes/channel.js";
import labelRoutes from "./src/routes/label.js";
import statusRoutes from "./src/routes/status.js";
import callRoutes from "./src/routes/call.js";
import configRoutes from "./src/routes/config.js";
import systemRoutes from "./src/routes/system.js";
import managerRoutes from "./src/routes/manager.js";
import { execSync } from "child_process";
import modifyTable from "./src/config/verificardb.js";
import WhatsAppService from "./src/services/WhatsAppService.js";
import Session from "./src/models/Session.js";
import { checkAndInitDatabase } from "./gerardb.js";
import { atualizarVersaoWa } from "./src/whatsapp/versaoWa.js";


const app = express();

const server = http.createServer(app);
const PORT = config.port;

const allowedOrigins = config.origins;

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
};

// Middleware
app.set("view engine", "ejs");
app.use(express.static("public"));
app.use(helmet());
app.use(cors(corsOptions));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.set("trust proxy", 1);

//Usar redis como cache
const ioredisAdapter = {
  get: (key) => redis.client.get(key),
  set: (key, val, opts) => (opts?.EX ? redis.client.set(key, val, "EX", opts.EX) : redis.client.set(key, val)),
  del: (key) => redis.client.del(key),
  expire: (key, ttl) => redis.client.expire(key, ttl),
  mget: (...keys) => redis.client.mget(...keys),
};

//Sistema de sessão (persistida no Redis). Também autentica o WebSocket /ws/call.
const sessionMiddleware = session({
  store: new RedisStore({ client: ioredisAdapter }),
  secret: config.manager_senha_admin,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: config.protocol == "https" ? true : false,
    maxAge: 1000 * 60 * 60 * 24 * 7, // 7 dias
  },
});
app.use(sessionMiddleware);


// Routes
app.use("/api/session", sessionRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/group", groupRoutes);
app.use("/api/profile", profileRoutes);
app.use("/api/privacy", privacyRoutes);
app.use("/api/channel", channelRoutes);
app.use("/api/label", labelRoutes);
app.use("/api/status", statusRoutes);
app.use("/api/call", callRoutes);
app.use("/api/config", configRoutes);
app.use("/api/system", systemRoutes);
app.use("/manager", managerRoutes);

// WebSocket servers: /ws (eventos) e /ws/call (áudio das chamadas ao vivo pelo painel).
// Com dois servidores no mesmo HTTP, cada um recusaria (400) o caminho do outro; por isso
// ficam em noServer e um único "upgrade" entrega cada conexão ao servidor certo.
const wss = new WebSocketServer({ noServer: true, maxPayload: 200 * 1024 * 1024 });
const WebSocket = new WebSocketService(wss);
const chamadasAoVivo = criarServidorChamadas({ sessionMiddleware });
const monitorEventos = criarServidorMonitor({ sessionMiddleware });

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname === "/ws") return wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  if (pathname === "/ws/call") return chamadasAoVivo.tratarUpgrade(req, socket, head);
  if (pathname === "/ws/monitor") return monitorEventos.tratarUpgrade(req, socket, head);
  socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
  socket.destroy();
});

// Conexão websocket
WhatsAppService.SetWebSocketService(WebSocket);

// Global error handler
app.use((err, req, res, next) => {
  logger.error(err);
  logger.error("Global error:", err);
  res.status(500).json({
    success: false,
    message: "Erro interno do servidor",
    error: config.isDevelopment ? err.message : undefined,
  });
});

app.post("/teste", (req, res) => {
  logger.info("Webhook de teste recebido", { body: req.body });

  res.json({
    success: true,
    message: "Webhook recebido com sucesso!",
    received: req.body,
    timestamp: new Date().toISOString()
  });
});

app.get("/", (req, res) => {
  return res.redirect("/manager/login");
});

// Initialize database and start server
async function startServer() {
  try {
    if (config.enableGlobalWebhook && !config.globalWebhookUrl) {
      logger.warn("⚠️ GLOBAL_WEBHOOK_URL não configurada, mas webhook global está habilitado");
    }
    if (config.globalApiKey === "default-api-key-change-me" && config.isProduction) {
      logger.error("❌ GLOBAL_API_KEY deve ser alterada em produção!");
      process.exit(1);
    }

    server.listen(PORT, "0.0.0.0", async () => {
      logger.info(`🚀 Flash API rodando na porta ${PORT}`);
      //Criar banco de dados
      await checkAndInitDatabase();

      logger.info("✅ Iniciando Flash API - WhatsApp Multi-Session");

      // Reenvio dos webhooks que falharam (fila no Redis)
      WebhookService.iniciarWorker();

      //iniciando as sessões de WhatsApp
      if (config.auto_iniciar_sessoes) {
        // Busca a versão atual do WhatsApp Web antes de conectar (evita o 405 "client_too_old").
        await atualizarVersaoWa({ forcar: true });
        WhatsAppService.initialize();
        setInterval(() => sincronizarStatusSessoes(), 30000).unref();
      } else {
        logger.warn("AUTO_INICIAR_SESSOES=false: as sessões salvas NÃO foram reconectadas");
      }
    });
  } catch (error) {
    logger.error(error);
    logger.error("❌ Erro ao iniciar servidor:");
    process.exit(1);
  }
}

// Graceful shutdown
process.on("SIGTERM", () => {
  // fecha conexões e (no provider zapo) grava as chaves pendentes antes de sair
  // Não espera o server.close(): conexões abertas (WebSocket/keep-alive) o seguram até o Docker matar o processo
  // (SIGKILL) antes de a zapo desconectar e gravar o que está pendente.
  server.close();
  WhatsAppService.encerrarTodas().finally(() => process.exit(0));
});

process.on("SIGINT", () => {
  // espera a zapo gravar as chaves pendentes no banco antes de sair
  WhatsAppService.encerrarTodas().finally(() => process.exit(0));
});
startServer();

export default { app, server, wss };
