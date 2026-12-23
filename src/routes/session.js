import express from "express";
import { v4 as uuidv4 } from "uuid";
import globalAuth from "../middleware/globalAuth.js";
import WhatsAppService from "../services/WhatsAppService.js";
import Session from "../models/Session.js";
import logger from "../utils/logger.js";
import authenticateApiKey from "../middleware/auth.js";
import axios from "axios";
import { limparDadosSessaoZapo } from "../whatsapp/store.js";
import path from "path";
import redis, { KEYS } from "../services/redis.js";

const router = express.Router();

//Verificar tipos ao criar sessão
async function tiposCreate(dados) {
  const {
    nome_sessao = "",
    apikey = "",
    proxy = {
      "protocol": "http",
      "username": "teste1234",
      "password": "teste1234",
      "host": "192.168.0.1",
      "port": "8080",
      "active": false
    },
    webhook_url = "",
    webhook_status = 0,
    events = ["message_received"],
    leitura_automatica = false,
    numero = "",
    rejeitar_ligacoes = false,
    msg_rejectcalls = "Não atendo ligações",
    ignorar_grupos = true,
  } = dados

  const activeProxy = proxy?.active || false
  let SessaoId = apikey ? apikey : uuidv4()

  const protocolos = [
    "http",
    "https",
    "socks4",
    "socks4a",
    "socks5",
    "socks5h"
  ];

  let finalNomeSessao = nome_sessao;
  if (nome_sessao.trim() == "") {
    const randomDigits = Math.floor(10000 + Math.random() * 90000);
    finalNomeSessao = `instacia_${randomDigits}`;
  }

  if (activeProxy && (!proxy?.protocol || !protocolos.includes(proxy.protocol))) {
    return {
      success: false,
      message: "protocol de proxy inválido."
    }
  }

  if (activeProxy && (!proxy?.username || proxy.username.trim() == '')) {
    return {
      success: false,
      message: "username de proxy inválido."
    }
  }

  if (activeProxy && (!proxy?.password || proxy.password.trim() == '')) {
    return {
      success: false,
      message: "password de proxy inválido."
    }
  }

  if (activeProxy && (!proxy?.host || proxy.host.trim() == '')) {
    return {
      success: false,
      message: "host de proxy inválido."
    }
  }

  if (activeProxy && (!proxy?.port || proxy.port.trim() == '')) {
    return {
      success: false,
      message: "port de proxy inválido."
    }
  }

  if (activeProxy && typeof proxy?.active !== "boolean") {
    return {
      success: false,
      message: "active de proxy inválido deve ser true ou false."
    }
  }

  if (!Array.isArray(events)) {
    return {
      success: false,
      message: "events deve ser um array evendos disponivel: ",
      events: [
        "connection_update",
        "qr_updated",
        "message_received",
        "message_update",
        "chats_set",
        "chats_update",
        "contacts_set",
        "contacts_update",
        "groups_update",
        "group_participants_update",
        "presence_update",
        "call",
        "call_update",
        "messaging_history_set"
      ]
    }
  }

  //Verificar apikey e nome
  const getSessaoId = await Session.findById(apikey)
  const getSessaoName = await Session.findByName(finalNomeSessao)
  if (getSessaoId || getSessaoName) {
    return {
      success: false,
      message: "Já existe uma sessão com essa apikey ou com esse nome"
    };
  }

  //verificar status webhook
  if (webhook_status !== 0 && webhook_status !== 1) {
    return {
      success: false,
      message: "webhook_status deve ser 1 ou 0"
    };
  }

  //verificar nome de usuario
  if (!finalNomeSessao || finalNomeSessao.length < 6) {
    return {
      success: false,
      message: "Nome da sessão deve conter 6 ou mais digitos"
    };
  }

  //Verificar tipo de nome de usuario
  if (finalNomeSessao == '<string>') {
    return {
      success: false,
      message: "Nome de sessão invalido",
    }
  }

  //Veirificar apikey
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(SessaoId)) {
    return {
      success: false,
      message: "A apikey fornecida não está no formato UUID v4 válido (ex: 83725a47-fc7a-404a-bbac-206d590bae8f)",
    }
  }

  if (typeof leitura_automatica !== "boolean") {
    return {
      success: false,
      message: "leitura_automatica deve ser true ou false",
    }
  }

  if (typeof rejeitar_ligacoes !== "boolean") {
    return {
      success: false,
      message: "rejeitar_ligacoes deve ser true ou false",
    }
  }

  if (typeof ignorar_grupos !== "boolean") {
    return {
      success: false,
      message: "ignorar_grupos deve ser true ou false",
    }
  }
  dados.nome_sessao = finalNomeSessao;
  dados.apikey = SessaoId;
  return {
    success: true,
    dados
  }
}

//Criar sessão
router.post("/create_sessao", globalAuth.authenticateGlobalApiKey, async (req, res) => {
  const verificar = await tiposCreate(req.body);
  if (!verificar?.success) {
    return res.status(400).json({
      success: false,
      message: verificar.message
    });
  }

  const add_sessao = verificar.dados
  const addSessao = await Session.addsessao(add_sessao)

  if (!addSessao) {
    return res.status(500).json({
      success: false,
      message: "Erro ao adicionar sessão"
    });
  }

  return res.status(200).json({
    success: true,
    message: "Sessão adicionada",
    data: add_sessao
  });

});

router.post("/creds", authenticateApiKey, async (req, res) => {
  try {
    //?apiurl=https://api.exemplo.com/api/session/creds&apikey=
    const sessionId = req.sessao.apikey
    const { creds, keys } = req.body
    const setcreds = await Session.setCreds(sessionId, creds, keys)

    if (setcreds.success) {
      Session.update(sessionId, {
        status: 'connected'
      })
      return res.status(200).json({
        success: true,
        message: "Sessão adicionada",
        data: {}
      });


    }
    return res.status(400).json({
      success: false,
      message: setcreds.message || "Erro ao injeta sessão"
    });
  } catch (error) {
    logger.error("Erro ao importar as credenciais da sessão:", error);
    return res.status(500).json({
      success: false,
      message: "Erro interno do servidor",
      error
    });
  }
});

//Conectar uma sessão
router.put("/conectar_sessao", authenticateApiKey, async (req, res) => {
  try {
    const { numero = null, reset = false } = req.body
    await WhatsAppService.limitReconnect.set(req.sessao.apikey, 0)
    await WhatsAppService.countQrcode.set(req.sessao.apikey, 0);

    // reset: true -> descarta as credenciais guardadas e gera um QR Code novo. Necessário quando a sessão caiu
    // por um motivo que mantém as credenciais (versão recusada, conexão substituída...) e elas já não conectam:
    // com credenciais guardadas a zapo não gera QR Code, só tenta logar de novo.
    if (reset === true || reset === "true") {
      const atual = WhatsAppService.sockets.get(req.sessao.apikey)
      if (atual) {
        try { atual.ev.removeAllListeners(); await atual.end() } catch { }
        WhatsAppService.sockets.delete(req.sessao.apikey)
      }
      await limparDadosSessaoZapo(req.sessao.apikey)
      logger.info(`Sessão ${req.sessao.apikey}: credenciais descartadas (reset) para gerar novo QR Code`)
    }

    const conect = await WhatsAppService.createSession(req.sessao.apikey, numero)
    if (!conect?.success) {
      const sessaoAtual = await WhatsAppService.GetSessao(req.sessao.apikey)
      return res.status(conect?.jaConectada ? 200 : 409).json({
        success: Boolean(conect?.jaConectada),
        message: conect?.message || "Não foi possível iniciar a conexão",
        data: sessaoAtual
      });
    }

    // Espera (até 30s) o QR Code / código de pareamento ficar pronto, ou a sessão conectar sozinha
    // (credenciais ainda válidas: reconecta direto, sem QR Code).
    const prazo = Date.now() + 30000
    let sessao = null
    while (Date.now() < prazo) {
      await WhatsAppService.delay(500);
      sessao = await WhatsAppService.GetSessao(req.sessao.apikey)
      if (!sessao) continue
      if (sessao.status === "connected") break
      if (numero ? sessao.code : sessao.qrcode) break
    }
    if (!sessao) {
      return res.status(500).json({
        success: false,
        message: "Erro ao buscar QRcode"
      });
    }
    if (sessao.status === "connected") {
      return res.status(200).json({
        success: true,
        message: "Sessão conectada (as credenciais ainda eram válidas, não precisa de QR Code)",
        data: sessao
      });
    }
    if (!(numero ? sessao.code : sessao.qrcode)) {
      logger.warn(`Sessão ${req.sessao.apikey}: sem QR Code após 30s (status: ${sessao.status}). Use "reset": true para descartar as credenciais.`)
      return res.status(504).json({
        success: false,
        message: `QR Code ainda não foi gerado (status: ${sessao.status}). Tente novamente; se continuar, envie "reset": true no corpo para descartar as credenciais antigas e gerar um QR novo.`,
        data: sessao
      });
    }
    return res.status(200).json({
      success: true,
      message: "Qrcode gerado",
      data: sessao
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Erro ao conectar sessão",
      error: error
    });
  }

});

//Reniciar uma sessão
router.put("/restart", authenticateApiKey, async (req, res) => {
  const sock = await WhatsAppService.sockets.get(req.sessao.apikey)
  if (sock) {
    try { sock.end() } catch (error) { }
  } else {
    // Sem conexão ativa (ex.: derrubada por outra instância): cria a conexão de novo.
    WhatsAppService.limitReconnect.set(req.sessao.apikey, 0)
    WhatsAppService.createSession(req.sessao.apikey, null).catch((erro) => logger.error(`Erro ao reiniciar a sessão: ${erro?.message || erro}`))
  }
  return res.status(200).json({
    success: true,
    message: "Sessão reniciada com sucesso",
    data: {}
  });
});

//Buscar status de uma sessão
router.get("/status", authenticateApiKey, async (req, res) => {
  try {
    const sessao = req.sessao;
    if (!sessao) {
      return res.json({
        success: false,
        message: "Sessão não encontrada",
      });
    }
    const proxy = await Session.getProxy(sessao.apikey);


    const dados = {
      ...sessao,
      proxy,
    };
    return res.json({
      success: true,
      dados,
    });
  } catch (error) {
    logger.error("Erro ao obter status:", error);
    res.status(500).json({
      success: false,
      message: "Erro interno do servidor",
    });
  }
});

//listar sessões
router.get("/list", globalAuth.authenticateGlobalApiKey, async (req, res) => {
  try {
    const getSessao = await Session.findAllSessao();
    const sessionsWithStats = await Promise.all(
      getSessao.map(async (session) => {
        const memorySession = await WhatsAppService.GetSessao(session.apikey);
        return {
          apikey: session.apikey,
          nome_sessao: session.nome_sessao,
          status: session.status,
          phoneNumber: session.numero,
          hasWebhook: !!session.webhook_url,
          createdAt: session.created_at,
          updatedAt: session.updated_at,
          inMemory: !!memorySession,
          isConnected: session.status == "connected" ? 'connected' : 'disconnected',
          reconnectAttempts: 0,
          lastConnected: null,
          connectionAttempts: 0,
        };
      }),
    );
    const stats = {
      total: getSessao.length,
      connected: getSessao.filter((s) => s.status === "connected").length,
      connecting: getSessao.filter((s) => s.status === "connecting" || s.status === "qr_ready").length,
      disconnected: getSessao.filter((s) => s.status === "disconnected").length,
    };

    const data = {
      stats,
      sessions: sessionsWithStats,
    };
    const response = {
      success: true,
      data: {
        ...data,
        total: getSessao.length,
        activeSessions: getSessao.filter((s) => s.status === "connected").length
      },
    };

    res.json(response);
  } catch (error) {
    logger.error("Erro ao listar sessões:", error);
    res.status(500).json({
      success: false,
      message: "Erro interno do servidor",
    });

  }

});

//Verificar saude da sessão
router.get("/health", globalAuth.authenticateGlobalApiKey, async (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Nada pra você ver aqui",
    data: {}
  });
});

//Deletar sessão
router.delete("/delete/:sessionId", globalAuth.authenticateGlobalApiKey, async (req, res) => {
  try {
    const { sessionId = null } = req.params

    if (!sessionId) return res.status(500).json({
      success: false,
      message: "Sessão não encontrada"
    });

    try {
      const sock = await WhatsAppService.sockets.get(sessionId)
      sock.logout();
    } catch (error) { }

    await Session.delete(sessionId, true)
    return res.status(200).json({
      success: true,
      message: "Sessão deletada com sucesso",
      data: {}
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Erro interno do servidor",
      error: error
    });
  }

});

//Desconectar sessão
router.delete("/desconect/", authenticateApiKey, async (req, res) => {
  try {
    const sock = WhatsAppService.sockets.get(req.sessao.apikey)
    if (sock) {
      // O logout emite "Intentional Logout"; o handler de conexão remove a sessão e limpa os dados da zapo.
      await sock.logout();
    } else {
      await Session.delete(req.sessao.apikey, false)
    }

    return res.status(200).json({
      success: true,
      message: "Whatsapp desconectado com sucesso",
      data: {}
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Erro ao desconectar whatsapp"
    });

  }
});

// Fotos de perfil em memória: o painel pede uma por sessão, e consultar o WhatsApp a cada vez travava a página
const FOTOS = new Map(); // apikey -> { expira, foto: Buffer | null }
const VALIDADE_FOTO_MS = 60 * 60 * 1000;
const VALIDADE_FALHA_MS = 5 * 60 * 1000;
const LIMITE_CONSULTA_MS = 4000;

async function baixarFoto(sock) {
  const url = await sock.profilePictureUrl(sock.user.id, "preview");
  if (!url) return null;
  const { data } = await axios.get(url, { responseType: "arraybuffer", timeout: LIMITE_CONSULTA_MS });
  return Buffer.from(data);
}

/** Foto da sessão (do cache, quando possível). Nunca espera mais que alguns segundos. */
async function fotoDaSessao(apiKey) {
  const guardada = FOTOS.get(apiKey);
  if (guardada && guardada.expira > Date.now()) return guardada.foto;

  const sock = WhatsAppService.sockets.get(apiKey);
  // Sem conexão a consulta ficaria esperando a reconexão: devolve o que já tinha (ou a imagem padrão).
  if (!sock?.online || !sock.user?.id) return guardada?.foto ?? null;

  let limite;
  try {
    const foto = await Promise.race([
      baixarFoto(sock),
      new Promise((_, reject) => { limite = setTimeout(() => reject(new Error("tempo esgotado")), LIMITE_CONSULTA_MS); }),
    ]);
    FOTOS.set(apiKey, { expira: Date.now() + VALIDADE_FOTO_MS, foto });
    return foto;
  } catch (error) {
    // Conta sem foto (ou privada) também cai aqui: guarda a falha para não consultar de novo a cada carregamento.
    logger.debug(`Sem foto de perfil (sessão ${apiKey}): ${error?.message || error}`);
    FOTOS.set(apiKey, { expira: Date.now() + VALIDADE_FALHA_MS, foto: guardada?.foto ?? null });
    return guardada?.foto ?? null;
  } finally {
    clearTimeout(limite);
  }
}

//buscar foto de perfil
router.get("/avatar/:apikey", async (req, res) => {
  const foto = await fotoDaSessao(req.params.apikey);
  if (!foto) {
    res.set("Cache-Control", "private, max-age=60");
    return res.redirect("/images/avatar.png"); // mesma URL para todas: o navegador baixa uma vez só
  }
  res.set("Cache-Control", "private, max-age=600");
  return res.type("image/jpeg").send(foto);
});

export default router;
