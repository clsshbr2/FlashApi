/**
 * Canais do WhatsApp (newsletter): listar, buscar, seguir, criar/editar/apagar e agir sobre mensagens.
 * Montado em /api/channel. Todas as rotas usam o header `apikey` da sessão.
 *
 * Para ENVIAR num canal em que você é admin, use as rotas normais de mensagem (/api/chat/send-text,
 * send-image...) com "jid": "...@newsletter".
 */
import express from "express";
import authenticateApiKey from "../middleware/auth.js";
import { imagemParaFotoPerfil, resolverMidia } from "../whatsapp/utils.js";
import { rotaSessao } from "./rotaSessao.js";

const router = express.Router();

const ehCanal = (jid) => typeof jid === "string" && jid.endsWith("@newsletter");
const MSG_JID = 'Informe o "jid" do canal (termina em @newsletter)';

/** Aceita o link completo (https://whatsapp.com/channel/XXXX) ou só o código. */
export function codigoConvite(valor) {
  const texto = String(valor ?? "").trim();
  const noLink = texto.match(/\/channel\/([^/?#\s]+)/);
  return noLink ? noLink[1] : texto;
}

/** jid informado, ou descoberto pelo convite; null se nenhum servir. */
async function resolverCanal(sock, { jid, invite } = {}) {
  if (ehCanal(jid)) return jid;
  if (!invite) return null;
  return (await sock.newsletterByInvite(codigoConvite(invite))).jid;
}

const limitar = (valor, padrao, maximo) => Math.min(Math.max(parseInt(valor, 10) || padrao, 1), maximo);

const prepararFoto = async (foto) => imagemParaFotoPerfil(await resolverMidia(foto));

// Canais que a conta segue ou administra
router.get("/list", authenticateApiKey, rotaSessao(async ({ sock }) => {
  const channels = await sock.newsletterList();
  return { total: channels.length, channels };
}, "Erro ao listar os canais"));

// Dados de um canal por ?jid= ou ?invite= (link ou código)
router.get("/info", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, invite } = req.query;
  if (ehCanal(jid)) return { channel: await sock.newsletterInfo(jid) };
  if (invite) return { channel: await sock.newsletterByInvite(codigoConvite(invite)) };
  return erroValidacao('Informe "jid" (@newsletter) ou "invite" (link ou código do canal)');
}, "Erro ao buscar o canal"));

// Busca no diretório público de canais
router.get("/search", authenticateApiKey, rotaSessao(async ({ req, sock }) => {
  const { q = "", limit, cursor } = req.query;
  return await sock.newsletterSearch({ searchText: String(q), limit: limitar(limit, 20, 100), startCursor: cursor || undefined });
}, "Erro ao pesquisar canais"));

router.post("/follow", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const jid = await resolverCanal(sock, req.body);
  if (!jid) return erroValidacao('Informe "jid" (@newsletter) ou "invite" (link ou código do canal)');
  await sock.newsletterFollow(jid);
  return { jid, message: "Canal seguido" };
}, "Erro ao seguir o canal"));

router.post("/unfollow", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  await sock.newsletterUnfollow(jid);
  return { jid, message: "Você deixou de seguir o canal" };
}, "Erro ao deixar de seguir o canal"));

router.post("/mute", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, mute = true } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  if (typeof mute !== "boolean") return erroValidacao('"mute" deve ser true ou false');
  await sock.newsletterMute(jid, mute);
  return { jid, muted: mute };
}, "Erro ao silenciar o canal"));

router.post("/create", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { name, description, picture } = req.body || {};
  if (typeof name !== "string" || !name.trim()) return erroValidacao('Informe o "name" do canal');
  const channel = await sock.newsletterCreate({
    name: name.trim(),
    description,
    picture: picture ? await prepararFoto(picture) : undefined,
  });
  return { channel };
}, "Erro ao criar o canal"));

// Altera nome, descrição e/ou foto ("picture": null remove a foto)
router.put("/update", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, name, description, picture } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  if (name === undefined && description === undefined && picture === undefined) {
    return erroValidacao('Informe ao menos um de: "name", "description", "picture"');
  }
  const dados = { name, description };
  if (picture !== undefined) dados.picture = picture === null ? null : await prepararFoto(picture);
  return { channel: await sock.newsletterUpdate(jid, dados) };
}, "Erro ao atualizar o canal"));

// Apaga o canal definitivamente: exige "confirm": true
router.delete("/delete", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, confirm } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  if (confirm !== true) return erroValidacao('Apagar um canal não tem volta: envie "confirm": true');
  await sock.newsletterDelete(jid);
  return { jid, message: "Canal apagado" };
}, "Erro ao apagar o canal"));

// Mensagens do canal, buscadas no WhatsApp (?jid=&limit=&before=serverId)
router.get("/messages", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, limit, before } = req.query;
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  const antes = before === undefined ? undefined : Number(before);
  if (antes !== undefined && !Number.isInteger(antes)) return erroValidacao('"before" deve ser o serverId (número) de uma mensagem');
  const messages = await sock.newsletterMessages(jid, { count: limitar(limit, 20, 100), before: antes });
  return { jid, total: messages.length, messages };
}, "Erro ao buscar as mensagens do canal"));

// Reage a uma mensagem do canal; "emoji": "" remove a reação
router.post("/react", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, serverId, emoji = "" } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  const id = Number(serverId);
  if (!Number.isInteger(id) || id <= 0) return erroValidacao('Informe o "serverId" (número) da mensagem do canal');
  await sock.newsletterReact(jid, id, String(emoji));
  return { jid, serverId: id, emoji: String(emoji) };
}, "Erro ao reagir no canal"));

// Edita o texto de uma mensagem do seu canal
router.post("/edit-message", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, messageId, text } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  if (!messageId || typeof text !== "string" || !text) return erroValidacao('Informe "messageId" e "text"');
  await sock.newsletterEditMessage(jid, messageId, text);
  return { jid, messageId, message: "Mensagem editada" };
}, "Erro ao editar a mensagem do canal"));

// Apaga uma mensagem do seu canal
router.post("/delete-message", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid, messageId } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  if (!messageId) return erroValidacao('Informe o "messageId"');
  await sock.newsletterRevokeMessage(jid, messageId);
  return { jid, messageId, message: "Mensagem apagada" };
}, "Erro ao apagar a mensagem do canal"));

// Assina as atualizações ao vivo (reações, visualizações) por alguns minutos
router.post("/live-updates", authenticateApiKey, rotaSessao(async ({ req, sock, erroValidacao }) => {
  const { jid } = req.body || {};
  if (!ehCanal(jid)) return erroValidacao(MSG_JID);
  const { durationSeconds } = await sock.newsletterSubscribeLiveUpdates(jid);
  return { jid, durationSeconds };
}, "Erro ao assinar as atualizações do canal"));

export default router;
