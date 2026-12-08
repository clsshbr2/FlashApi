/** Conversões dos dados de canais (newsletter) da zapo para o formato da API. */
import { proto } from "zapo-js";
import { paraJsonApi } from "./utils.js";

const filhos = (no, tag) => (Array.isArray(no?.content) ? no.content.filter((f) => f?.tag === tag) : []);
const filho = (no, tag) => filhos(no, tag)[0];
const numero = (valor) => (valor === undefined || valor === null || valor === "" ? undefined : Number(valor));

/** Converte a resposta (nó XML) de "buscar mensagens do canal" numa lista de mensagens. */
export function lerMensagensCanal(resposta, jid) {
  return filhos(filho(resposta, "messages"), "message").map((no) => {
    let message = null;
    const texto = filho(no, "plaintext")?.content;
    if (texto instanceof Uint8Array) {
      try {
        message = paraJsonApi(proto.Message.decode(texto));
      } catch {
        // mensagem em formato desconhecido: devolve só os metadados
      }
    }
    return {
      key: {
        remoteJid: jid,
        id: no.attrs?.id,
        serverId: numero(no.attrs?.server_id),
        fromMe: no.attrs?.is_sender === "true",
      },
      type: no.attrs?.type,
      messageTimestamp: numero(no.attrs?.t),
      views: numero(filho(no, "views_count")?.attrs?.count),
      forwards: numero(filho(no, "forwards_count")?.attrs?.count),
      reactions: filhos(filho(no, "reactions"), "reaction").map((r) => ({ emoji: r.attrs?.code, count: numero(r.attrs?.count) })),
      message,
    };
  });
}

/** Atualização de uma mensagem de canal -> { evento, dados } publicado pela API (ou null). */
export function converterAtualizacaoCanal(evento) {
  const { update } = evento || {};
  if (!update) return null;
  const base = {
    jid: evento.chatJid,
    id: evento.stanzaId,
    serverId: evento.parentMessageServerId,
    timestamp: evento.timestampSeconds,
  };
  switch (update.kind) {
    case "reaction":
      return {
        evento: "newsletter.reaction",
        dados: { ...base, fromMe: update.isSender, revoked: update.revoked, reactions: (update.reactions || []).map((r) => ({ emoji: r.code, count: r.count })) },
      };
    case "counters":
      return { evento: "newsletter.view", dados: { ...base, views: update.views, forwards: update.forwards, responses: update.responses } };
    case "edit":
      return { evento: "newsletter.message-update", dados: { ...base, action: "edit", message: paraJsonApi(update.message) } };
    case "revoke":
      return { evento: "newsletter.message-update", dados: { ...base, action: "delete" } };
    case "poll_vote":
      return {
        evento: "newsletter.message-update",
        dados: { ...base, action: "poll_vote", fromMe: update.isSender, votes: (update.votes || []).map((v) => ({ optionHash: Buffer.from(v.optionHash).toString("base64"), count: v.count })) },
      };
    default:
      return null;
  }
}

/** Notificação sobre o canal em si -> { evento, dados } (ou null quando é só o envelope das atualizações). */
export function converterNotificacaoCanal(evento) {
  if (!evento?.newsletterJid || evento.action === "live_updates") return null;
  const participantes = evento.action === "subscribers_count_change" || evento.action === "membership_revoke";
  return {
    evento: participantes ? "newsletter-participants.update" : "newsletter-settings.update",
    dados: { jid: evento.newsletterJid, action: evento.action, type: evento.subType, details: paraJsonApi(evento.details || {}) },
  };
}
