/**
 * Arquivar, fixar, silenciar e etiquetas: o WhatsApp sincroniza tudo isso entre os aparelhos pelo
 * "app state". Aqui cada mudança (feita pela API ou no celular) é guardada e publicada.
 *
 *  - arquivada/fixada/silenciada: no histórico de conversas da zapo (aparece em /api/chat/chats);
 *  - etiquetas e quais conversas têm cada uma: no Redis (a zapo não guarda).
 */
import redis from "../services/redis.js";
import logger from "../utils/logger.js";

const chaveEtiquetas = (sessionId) => `etiquetas:${sessionId}`;
const chaveConversas = (sessionId) => `etiquetas-conversas:${sessionId}`;

const paraNumero = (valor) => (typeof valor?.toNumber === "function" ? valor.toNumber() : Number(valor) || 0);

export async function listarEtiquetas(sessionId) {
  const [etiquetas, conversas] = await Promise.all([
    redis.client.hgetall(chaveEtiquetas(sessionId)),
    redis.client.smembers(chaveConversas(sessionId)),
  ]);
  const porEtiqueta = new Map();
  for (const item of conversas) {
    const [id, jid] = item.split("|");
    if (!porEtiqueta.has(id)) porEtiqueta.set(id, []);
    porEtiqueta.get(id).push(jid);
  }
  return Object.values(etiquetas)
    .map((texto) => JSON.parse(texto))
    .map((etiqueta) => ({ ...etiqueta, chats: porEtiqueta.get(etiqueta.id) || [] }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

export async function obterEtiqueta(sessionId, id) {
  const texto = await redis.client.hget(chaveEtiquetas(sessionId), String(id));
  return texto ? JSON.parse(texto) : null;
}

async function removerEtiqueta(sessionId, id) {
  await redis.client.hdel(chaveEtiquetas(sessionId), id);
  const conversas = await redis.client.smembers(chaveConversas(sessionId));
  const desta = conversas.filter((item) => item.startsWith(`${id}|`));
  if (desta.length) await redis.client.srem(chaveConversas(sessionId), ...desta);
}

export async function limparEtiquetas(sessionId) {
  await redis.client.del(chaveEtiquetas(sessionId), chaveConversas(sessionId));
}

/**
 * Guarda e publica uma mudança no formato do evento "mutation" da zapo.
 * As que vêm da carga inicial (snapshot) são só guardadas, para não disparar centenas de webhooks.
 */
export async function aplicarMutacao(sock, mutacao) {
  const { schema, operation, chatJid, source } = mutacao;
  const publicar = source !== "snapshot";
  const guardarConversa = (dados) => sock.store.session(sock.sessionId).threads.upsert({ jid: chatJid, ...dados });
  const atualizarConversa = async (guardar, publicado = guardar) => {
    await guardarConversa(guardar);
    if (publicar) sock.emitir("chats.update", [{ id: chatJid, ...publicado }]);
  };

  switch (schema) {
    case "Archive":
      if (operation !== "set") return;
      return atualizarConversa({ archived: Boolean(mutacao.archived) });
    case "Pin": {
      if (operation !== "set") return;
      const pinned = Boolean(mutacao.pinned);
      // Fixar uma conversa arquivada a desarquiva.
      return atualizarConversa(pinned ? { pinned, archived: false } : { pinned });
    }
    case "Mute": {
      if (operation !== "set") return;
      const muteEndMs = mutacao.muted ? paraNumero(mutacao.muteEndTimestamp) : 0;
      return atualizarConversa({ muteEndMs }, { muteEndTime: muteEndMs });
    }
    case "LabelEdit": {
      const id = String(mutacao.labelId);
      const deleted = operation === "remove" || Boolean(mutacao.deleted);
      const etiqueta = { id, name: mutacao.name || "", color: mutacao.color ?? 0, predefinedId: mutacao.predefinedId ?? undefined };
      if (deleted) await removerEtiqueta(sock.sessionId, id);
      else await redis.client.hset(chaveEtiquetas(sock.sessionId), id, JSON.stringify(etiqueta));
      if (publicar) sock.emitir("labels.edit", { ...etiqueta, deleted });
      return;
    }
    case "LabelJid": {
      const id = String(mutacao.labelId);
      const marcada = operation === "set" && Boolean(mutacao.labeled);
      await redis.client[marcada ? "sadd" : "srem"](chaveConversas(sock.sessionId), `${id}|${chatJid}`);
      if (publicar) {
        sock.emitir("labels.association", {
          type: marcada ? "add" : "remove",
          association: { type: "label_jid", chatId: chatJid, labelId: id },
        });
      }
      return;
    }
    default:
  }
}

/** Liga as mudanças feitas em outros aparelhos (celular, Web). */
export function ligarEstadoConversas(sock) {
  sock.client.on("mutation", (mutacao) => {
    aplicarMutacao(sock, mutacao).catch((erro) => {
      logger.warn(`Sessão ${sock.sessionId}: falha ao guardar mudança de conversa (${mutacao?.schema}): ${erro?.message || erro}`);
    });
  });
}
