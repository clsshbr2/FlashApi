/**
 * Store (armazenamento) da zapo em PostgreSQL.
 *
 * A zapo guarda credenciais, chaves Signal, sessões e estado de app em
 * tabelas próprias (prefixo `zapo_`). As tabelas são criadas automaticamente
 * na primeira conexão (migrations internas do @zapo-js/store-postgres), então
 * NÃO é preciso alterar o `supabase/migrations/postgres.sql`.
 *
 * A zapo também guarda sozinha mensagens, chats e contatos (tabelas
 * `zapo_mailbox_*`); a API não grava nada disso manualmente, apenas consulta
 * (veja "Consultas" no fim do arquivo).
 *
 * Um único store é compartilhado por todas as sessões; cada sessão é
 * separada pelo `sessionId` (que continua sendo a `apikey` da sessão).
 */
import { createStore, proto } from "zapo-js";
import { limparEtiquetas } from "./estadoConversas.js";
import { createPostgresStore } from "@zapo-js/store-postgres";
import config from "../config/env.js";
import logger from "../utils/logger.js";
import { execute } from "../config/database.js";
import { desembrulharMensagem, extrairMidia, paraJsonApi } from "./utils.js";

/** Prefixo das tabelas da zapo (evita colisão com as tabelas da API). */
export const PREFIXO_TABELAS = "zapo_";

let storeUnico = null;
let resultadoPg = null;

/**
 * Retorna (criando na primeira chamada) o store compartilhado da zapo.
 */
export function obterStoreZapo() {
  if (storeUnico) return storeUnico;

  resultadoPg = createPostgresStore({
    // Pool próprio da zapo, com as mesmas credenciais do banco da API.
    pool: {
      host: config.host,
      port: config.porta,
      user: config.user,
      password: config.password,
      database: config.database,
      max: Number(process.env.ZAPO_DB_POOL_MAX) || 10,
      keepAlive: true,
      // Sem limite, uma conexão morta com o banco deixava o processamento das mensagens esperando para sempre.
      connectionTimeoutMillis: 30000,
      query_timeout: 60000,
    },
    tablePrefix: PREFIXO_TABELAS,
  });

  storeUnico = createStore({
    backends: { pg: resultadoPg },
    providers: {
      // Domínios obrigatórios para a sessão continuar logada após reiniciar.
      auth: "pg",
      signal: "pg",
      preKey: "pg",
      session: "pg",
      identity: "pg",
      senderKey: "pg",
      appState: "pg",
      privacyToken: "pg",
      // Histórico: a zapo guarda mensagens, chats e contatos sozinha.
      messages: "pg",
      threads: "pg",
      contacts: "pg",
    },
    // Segredo das mensagens (necessário para decifrar votos de enquete) sobrevive
    // a reinícios da API. As linhas expiradas são removidas por iniciarLimpezaStore().
    cacheProviders: { messageSecret: "pg", retry: "pg" },
  });

  logger.info(`Store da zapo iniciado (PostgreSQL, prefixo "${PREFIXO_TABELAS}")`);
  return storeUnico;
}

const limpezas = new Map();

/**
 * Inicia (uma vez por sessão) a limpeza periódica das linhas expiradas dos
 * caches guardados no PostgreSQL. Sem isso as tabelas de cache só crescem.
 */
export function iniciarLimpezaStore(sessionId) {
  if (!resultadoPg || limpezas.has(sessionId)) return;
  limpezas.set(sessionId, resultadoPg.startCleanup(sessionId));
}

/** Para a limpeza periódica de uma sessão (quando ela é encerrada). */
export function pararLimpezaStore(sessionId) {
  limpezas.get(sessionId)?.stop();
  limpezas.delete(sessionId);
}

/**
 * Apaga TODOS os dados da zapo de uma sessão (credenciais, chaves, etc.).
 * Chamado quando a sessão é deletada ou desvinculada.
 */
export async function limparDadosSessaoZapo(sessionId) {
  try {
    // Libera o pacote de store que a zapo mantém em cache para a sessão. Sem isso, ao reconectar com o
    // mesmo sessionId ela reaproveita as credenciais antigas (já apagadas do banco) e a sessão não conecta.
    if (storeUnico) await storeUnico.session(sessionId).destroy();
    await limparEtiquetas(sessionId);
    // Descobre dinamicamente as tabelas da zapo que possuem a coluna session_id.
    const { rows } = await execute(
      `SELECT DISTINCT table_name
         FROM information_schema.columns
        WHERE column_name = 'session_id'
          AND table_schema = current_schema()
          AND table_name LIKE $1`,
      [`${PREFIXO_TABELAS}%`],
    );

    for (const { table_name: tabela } of rows) {
      // O nome da tabela vem do catálogo do banco (não do usuário), mas
      // validamos mesmo assim antes de montar o SQL.
      if (!/^[a-z0-9_]+$/i.test(tabela)) continue;
      await execute(`DELETE FROM "${tabela}" WHERE session_id = $1`, [sessionId]);
    }
  } catch (erro) {
    logger.error(`Erro ao limpar dados da zapo da sessão ${sessionId}: ${erro?.message || erro}`);
  }
}

/** Encerra o pool do store (usado no desligamento da aplicação). */
export async function encerrarStoreZapo() {
  try {
    // Destrói os pacotes de cada sessão e o backend (grava o que ainda estiver pendente).
    await storeUnico?.destroy();
    await resultadoPg?.destroy();
  } catch {
    // ignora erros no desligamento
  } finally {
    for (const poller of limpezas.values()) poller.stop();
    limpezas.clear();
    storeUnico = null;
    resultadoPg = null;
  }
}

// ============================================================== Consultas
// Leitura do que a zapo guardou. Mensagens ficam como bytes do proto; chats e
// contatos são lidos direto das tabelas porque o contrato da zapo não lista/busca.

const T = (nome) => `${PREFIXO_TABELAS}mailbox_${nome}`;

/**
 * Bytes guardados pela zapo -> mensagem no formato da API (JSON, binários em base64).
 * O decode da zapo já devolve um objeto comum ({ conversation, imageMessage, ... });
 * o antigo proto.Message.toObject (da Baileys) não existe aqui. Bytes inválidos -> null.
 */
function decodificarMensagem(bytes) {
  if (!bytes) return null;
  try {
    return paraJsonApi(proto.Message.decode(bytes));
  } catch {
    return null;
  }
}

function paraMensagemApi(registro) {
  const conteudo = decodificarMensagem(registro.messageBytes);
  return {
    key: { id: registro.id, remoteJid: registro.threadJid, fromMe: registro.fromMe, participant: registro.participantJid || undefined },
    message: conteudo,
    messageTimestamp: registro.timestampMs ? Math.floor(registro.timestampMs / 1000) : undefined,
  };
}

/** Mensagens de uma conversa, da mais nova para a mais antiga. */
export async function listarMensagens(sessionId, jid, limite = 50, antesDeMs) {
  const registros = await obterStoreZapo().session(sessionId).messages.listByThread(jid, limite, antesDeMs);
  return registros.map(paraMensagemApi);
}

/** Uma mensagem pelo ID (ou null). */
export async function obterMensagem(sessionId, id) {
  const registro = await obterStoreZapo().session(sessionId).messages.getById(id);
  return registro ? paraMensagemApi(registro) : null;
}

/**
 * Prévia de uma mensagem para a lista de conversas: { type, text }.
 * `type` = text | image | video | audio | document | sticker | location | contact | poll | reaction | deleted | other
 */
export function previaMensagem(mensagem) {
  const m = desembrulharMensagem(mensagem);
  if (!m || typeof m !== "object") return { type: "other", text: "" };
  if (m.conversation) return { type: "text", text: m.conversation };
  if (m.extendedTextMessage) return { type: "text", text: m.extendedTextMessage.text || "" };
  const midia = extrairMidia(m);
  if (midia) {
    const interna = m[midia.chave];
    const rotulos = { image: "📷 Foto", video: "🎥 Vídeo", audio: interna.ptt ? "🎤 Áudio" : "🎵 Áudio", sticker: "Figurinha", document: `📄 ${midia.fileName}` };
    return { type: midia.tipo, text: interna.caption || rotulos[midia.tipo] };
  }
  if (m.locationMessage || m.liveLocationMessage) return { type: "location", text: "📍 Localização" };
  if (m.contactMessage || m.contactsArrayMessage) return { type: "contact", text: `👤 ${m.contactMessage?.displayName || "Contato"}` };
  const enquete = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
  if (enquete) return { type: "poll", text: `📊 ${enquete.name || "Enquete"}` };
  if (m.reactionMessage) return { type: "reaction", text: `Reagiu ${m.reactionMessage.text || ""}`.trim() };
  if (m.protocolMessage?.type === "REVOKE" || m.protocolMessage?.type === 0) return { type: "deleted", text: "🚫 Mensagem apagada" };
  // Edição (protocolMessage tipo 14 = MESSAGE_EDIT): mostra o conteúdo novo
  if (m.protocolMessage?.editedMessage) return { ...previaMensagem(m.protocolMessage.editedMessage), edited: true };
  const corpo = m.buttonsMessage?.contentText || m.listMessage?.description || m.interactiveMessage?.body?.text
    || m.interactiveMessage?.header?.title || m.templateMessage?.hydratedTemplate?.hydratedContentText
    || m.templateMessage?.hydratedFourRowTemplate?.hydratedContentText;
  if (corpo) return { type: "text", text: corpo };
  return { type: "other", text: "" };
}

/** Filtros da lista de conversas: por tipo e arquivadas. */
const FILTROS_CHATS_TIPO = {
  todos: "",
  privados: `AND t.jid NOT LIKE '%@g.us' AND t.jid NOT LIKE '%@newsletter' AND t.jid NOT LIKE '%@broadcast'`,
  grupos: `AND t.jid LIKE '%@g.us'`,
};
export const TIPOS_CHATS = Object.keys(FILTROS_CHATS_TIPO);

/**
 * Conversas paginadas, **da mais recente para a mais antiga** (fixadas primeiro), com a última
 * mensagem (prévia), o nome do contato e o link da foto — o que uma tela de atendimento precisa.
 * Usa o índice (session_id, thread_jid, timestamp_ms) da zapo para achar a última mensagem.
 */
export async function listarChats(sessionId, { page = 1, limit = 50, search = "", tipo = "todos", arquivadas } = {}) {
  const params = [sessionId];
  let filtro = FILTROS_CHATS_TIPO[tipo] ?? "";
  if (arquivadas === true) filtro += " AND t.archived = TRUE";
  if (arquivadas === false) filtro += " AND t.archived IS NOT TRUE";
  if (search) {
    params.push(`%${search}%`);
    filtro += ` AND (t.name ILIKE $2 OR t.jid ILIKE $2 OR ct.display_name ILIKE $2 OR ct.push_name ILIKE $2 OR ct.phone_number ILIKE $2)`;
  }

  // Contato da conversa: pelo JID (LID, chave primária) ou pelo número (índice de phone_number)
  const contato = `LEFT JOIN LATERAL (
        SELECT c.display_name, c.push_name, c.phone_number FROM ${T("contacts")} c
         WHERE c.session_id = t.session_id AND c.jid = t.jid
        UNION ALL
        SELECT c.display_name, c.push_name, c.phone_number FROM ${T("contacts")} c
         WHERE c.session_id = t.session_id AND c.phone_number = t.jid
        LIMIT 1
      ) ct ON t.jid NOT LIKE '%@g.us'`;
  const where = `WHERE t.session_id = $1 ${filtro}`;

  const [{ rows }, { rows: total }] = await Promise.all([
    execute(
      `SELECT t.jid, t.name, t.unread_count, t.archived, t.pinned, t.mute_end_ms, t.marked_as_unread,
              ct.display_name, ct.push_name, ct.phone_number,
              ult.message_id AS ultimo_id, ult.timestamp_ms AS ultimo_ms, ult.from_me AS ultimo_meu, ult.message_bytes AS ultimo_bytes
         FROM ${T("threads")} t
         ${contato}
         LEFT JOIN LATERAL (
              SELECT m.message_id, m.timestamp_ms, m.from_me, m.message_bytes FROM ${T("messages")} m
               WHERE m.session_id = t.session_id AND m.thread_jid = t.jid
               ORDER BY m.timestamp_ms DESC, m.message_id DESC
               LIMIT 1
         ) ult ON TRUE
        ${where}
        ORDER BY t.pinned DESC NULLS LAST, ult.timestamp_ms DESC NULLS LAST, t.jid
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit],
    ),
    execute(`SELECT COUNT(*) AS total FROM ${T("threads")} t ${search ? contato : ""} ${where}`, params),
  ]);

  const data = rows.map((r) => {
    let previa = null;
    if (r.ultimo_id) {
      const conteudo = decodificarMensagem(r.ultimo_bytes);
      previa = { id: r.ultimo_id, timestamp: Math.floor(Number(r.ultimo_ms) / 1000), fromMe: r.ultimo_meu, ...previaMensagem(conteudo) };
    }
    const isGroup = r.jid.endsWith("@g.us");
    return {
      jid: r.jid,
      // nome para exibir: o da conversa (grupos), o da agenda, o pushName ou o número
      name: r.name || r.display_name || r.push_name || (r.phone_number || r.jid).split("@")[0],
      phoneNumber: r.phone_number || (r.jid.endsWith("@s.whatsapp.net") ? r.jid : null),
      isGroup,
      unread_count: r.unread_count,
      archived: r.archived,
      pinned: r.pinned,
      mute_end_ms: r.mute_end_ms,
      marked_as_unread: r.marked_as_unread,
      lastMessage: previa,
      avatar: `/api/contact/avatar/${encodeURIComponent(sessionId)}/${encodeURIComponent(r.jid)}`,
    };
  });

  const totalChats = Number(total[0]?.total) || 0;
  return { page, limit, total: totalChats, pages: Math.ceil(totalChats / limit), data };
}

/**
 * Filtros de contatos. A zapo guarda TODO contato que ela vê (membros de grupos, agenda
 * sincronizada...), então "todos" costuma trazer milhares de pessoas com quem nunca se falou.
 *  - conversas: só quem tem conversa privada com a conta (padrão)
 *  - agenda:    só quem está salvo na agenda do celular (tem nome da agenda)
 *  - todos:     tudo o que a zapo guardou
 */
export const FILTROS_CONTATOS = {
  // a conversa pode estar guardada pelo LID ou pelo número
  conversas: `AND EXISTS (SELECT 1 FROM ${T("threads")} t
                WHERE t.session_id = c.session_id
                  AND t.jid IN (c.jid, c.lid, c.phone_number, c.phone_number || '@s.whatsapp.net'))`,
  agenda: "AND c.display_name IS NOT NULL",
  todos: "",
};

/** Contatos da sessão por nome, com filtro, busca e paginação opcional. */
export async function listarContatos(sessionId, { filtro = "conversas", busca = "", page, limit } = {}) {
  const params = [sessionId];
  let where = `WHERE c.session_id = $1 ${FILTROS_CONTATOS[filtro] ?? FILTROS_CONTATOS.conversas}`;
  if (busca) {
    params.push(`%${busca}%`);
    where += ` AND (c.display_name ILIKE $2 OR c.push_name ILIKE $2 OR c.phone_number ILIKE $2 OR c.jid ILIKE $2 OR c.username ILIKE $2)`;
  }

  let paginacao = "";
  if (page) {
    params.push(limit, (page - 1) * limit);
    paginacao = `LIMIT $${params.length - 1} OFFSET $${params.length}`;
  }

  const [{ rows }, { rows: total }] = await Promise.all([
    execute(
      `SELECT c.jid, c.display_name, c.push_name, c.lid, c.phone_number, c.username
         FROM ${T("contacts")} c ${where}
        ORDER BY COALESCE(c.display_name, c.push_name, c.jid) ${paginacao}`,
      params,
    ),
    page ? execute(`SELECT COUNT(*) AS total FROM ${T("contacts")} c ${where}`, params.slice(0, busca ? 2 : 1)) : Promise.resolve({ rows: null }),
  ]);
  return { contatos: rows, total: total ? Number(total[0]?.total) || 0 : rows.length };
}

/** Totais usados na tela de configuração da sessão. */
export async function estatisticasSessao(sessionId) {
  const contar = async (tabela, extra = "") => {
    const { rows } = await execute(`SELECT COUNT(*) AS total FROM ${T(tabela)} WHERE session_id = $1 ${extra}`, [sessionId]);
    return Number(rows[0]?.total) || 0;
  };
  try {
    const [mensagens, enviadas, contatos, chats, grupos] = await Promise.all([
      contar("messages"),
      contar("messages", "AND from_me = TRUE"),
      contar("contacts"),
      contar("threads"),
      contar("threads", "AND jid LIKE '%@g.us'"),
    ]);
    return {
      mensagens: [{ total_mensagens: mensagens, mensagens_enviadas: enviadas, mensagens_recebidas: mensagens - enviadas }],
      contatos: [{ total_contatos: contatos }],
      chats: [{ total_chats: chats, chats_grupo: grupos, chats_privados: chats - grupos }],
      grupos: [{ total_grupos: grupos }],
    };
  } catch (erro) {
    logger.error(`Erro ao buscar estatísticas da sessão ${sessionId}: ${erro?.message || erro}`);
    return {
      mensagens: { total_mensagens: 0, mensagens_enviadas: 0, mensagens_recebidas: 0 },
      contatos: { total_contatos: 0 },
      chats: { total_chats: 0, chats_grupo: 0, chats_privados: 0 },
      grupos: { total_grupos: 0 },
    };
  }
}
