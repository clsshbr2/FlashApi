/**
 * Mensagens interativas: lista, botões de resposta, mensagem interativa
 * (native flow) e carrossel.
 *
 * Tudo é montado como objeto de proto puro (formato do WhatsApp) e enviado
 * pela zapo, que monta sozinha os nós "biz" necessários para cada tipo.
 */
import { proto } from "zapo-js";
import WhatsAppService from "./WhatsAppService.js";
import logger from "../utils/logger.js";

const { ListMessage, ButtonsMessage } = proto.Message;

// ---------------------------------------------------------------- Auxiliares

/** Normaliza o destino: se vier só o número, completa com @s.whatsapp.net. */
const normalizarDestino = (jid) => (jid.includes("@") ? jid : `${jid}@s.whatsapp.net`);

/** Atraso em ms informado na requisição (padrão 1200). */
const atrasoDaRequisicao = (data) => (Number.isFinite(Number(data.delay)) ? Number(data.delay) : 1200);

/** Busca a sessão conectada; lança erro com mensagem amigável se não existir. */
async function obterSessaoConectada(sessionId) {
    const sock = WhatsAppService.sockets.get(sessionId);
    const session = sock ? await WhatsAppService.GetSessao(sessionId) : null;
    if (!sock || !session) throw Object.assign(new Error("Sessão não conectada"), { amigavel: true });
    return sock;
}

/** Erro de validação que volta para quem chamou a API (sem log de erro). */
const erroAmigavel = (mensagem) => Object.assign(new Error(mensagem), { amigavel: true });

/**
 * Parâmetros do botão de copiar (cta_copy) no formato que o iOS aceita: "copy_code" e "id" sempre
 * como texto (o iPhone ignora o toque quando chegam como número) e "copy_code" obrigatório.
 */
function parametrosCopiar({ display_text, id, copy_code, ...resto }) {
    const codigo = copy_code === undefined || copy_code === null ? "" : String(copy_code);
    if (!codigo.trim()) throw erroAmigavel('O botão de copiar (cta_copy) precisa de "copy_code" preenchido.');
    return {
        ...resto,
        display_text: String(display_text ?? "Copiar"),
        id: String(id ?? `copy_${Date.now()}`),
        copy_code: codigo,
    };
}

/** Lê o buttonParamsJson do botão (texto ou objeto) como objeto; null se não for JSON. */
function lerParametros(botao) {
    if (typeof botao.buttonParamsJson !== "string") return botao.buttonParamsJson ?? {};
    try {
        return JSON.parse(botao.buttonParamsJson);
    } catch {
        return null;
    }
}

/** buttonParamsJson como texto; no botão de copiar (cta_copy) normaliza os parâmetros para o iOS. */
function parametrosDoBotao(botao) {
    const bruto = typeof botao.buttonParamsJson === "string" ? botao.buttonParamsJson : JSON.stringify(botao.buttonParamsJson);
    if (botao.name !== "cta_copy") return bruto;
    const params = lerParametros(botao);
    if (!params || typeof params !== "object") throw erroAmigavel("buttonParamsJson do cta_copy não é um JSON válido.");
    return JSON.stringify(parametrosCopiar(params));
}

/**
 * Com "copyInBody": true, repete os códigos dos botões de copiar no fim do texto, para que a pessoa
 * consiga copiar segurando a mensagem nos aparelhos em que o botão não funciona.
 */
function textoComCodigos(texto, codigos, ativo) {
    const lista = codigos.filter(Boolean);
    if (!ativo || !lista.length) return texto || "";
    return [texto || "", ...lista].filter(Boolean).join("\n\n");
}

/**
 * Envelope opcional ("wrapper" no corpo), para clientes que não mostram os botões sem ele (ex.: iPhone):
 *  - true | "viewOnce": viewOnceMessage + messageContextInfo. Funciona no iPhone, mas o seu aparelho mostra
 *    "Você enviou uma mensagem de visualização única de outro dispositivo".
 *  - "contexto": só messageContextInfo (deviceListMetadata) no nível superior, sem envelope.
 *  - "viewOnceV2" | "documentWithCaption": outros envelopes do proto, para testar no iPhone.
 *  - "ephemeral": ephemeralMessage + messageContextInfo (não marca como visualização única).
 * Sem o campo, usa "viewOnce" (padrão: é o único que chega no iPhone, Android e mostra no Web com copyInBody). Para enviar direto, sem envelope, use false ou "nenhum".
 */
const CONTEXTO_DISPOSITIVOS = { deviceListMetadata: {}, deviceListMetadataVersion: 2 };
const comEnvelope = (mensagem, data) => {
    const w = data?.wrapper;
    const tipo = w === true ? "viewOnce" : w === undefined || w === null || w === "" ? "viewOnce" : w;
    switch (tipo) {
        case "viewOnce":
            return { viewOnceMessage: { message: { messageContextInfo: CONTEXTO_DISPOSITIVOS, ...mensagem } } };
        case "viewOnceV2":
            return { viewOnceMessageV2: { message: { messageContextInfo: CONTEXTO_DISPOSITIVOS, ...mensagem } } };
        case "documentWithCaption":
            return { documentWithCaptionMessage: { message: { messageContextInfo: CONTEXTO_DISPOSITIVOS, ...mensagem } } };
        case "ephemeral":
            return { ephemeralMessage: { message: { messageContextInfo: CONTEXTO_DISPOSITIVOS, ...mensagem } } };
        case "contexto":
            return { messageContextInfo: CONTEXTO_DISPOSITIVOS, ...mensagem };
        default:
            return mensagem;
    }
};

/**
 * Envia o proto simulando "digitando" antes e "pausado" depois.
 * Retorna o id da mensagem enviada.
 */
async function enviarComPresenca(sock, jid, mensagemProto, atraso, botBiz = false) {
    await WhatsAppService.delay(atraso);
    await sock.sendPresenceUpdate("composing", jid);
    await WhatsAppService.delay(1200);
    // Passa por proto.Message (encode/decode): valida os campos e envia exatamente o que vai para o fio.
    const id = await sock.enviarProto(jid, proto.Message.decode(proto.Message.encode(mensagemProto).finish()), { botBiz });
    await WhatsAppService.delay(100);
    await sock.sendPresenceUpdate("paused", jid);
    return id;
}

/** Executa um envio padronizando o retorno { success, message, error }. */
async function executar(nome, sessionId, data, montarEEnviar) {
    try {
        const sock = await obterSessaoConectada(sessionId);
        const jid = normalizarDestino(data.jid);
        const id = await montarEEnviar(sock, jid);
        return { success: true, message: id };
    } catch (error) {
        if (error.amigavel) return { success: false, message: error.message };
        logger.error(`Erro ao enviar ${nome}: `, error.message || error);
        return { success: false, message: `Erro ao enviar ${nome}`, error: error.message || error };
    }
}

/**
 * Faz o upload da mídia e devolve o imageMessage/videoMessage/documentMessage
 * pronto para o proto. `fonte` é o objeto da requisição:
 * { url: <http | data URI | buffer>, caption }.
 */
async function enviarMidia(sock, tipo, fonte, extras = {}) {
    const resultado = await sock.prepararMidia({ [tipo]: fonte.url, caption: fonte.caption || "", ...extras });
    return resultado[`${tipo}Message`];
}

// -------------------------------------------------------------------- Lista

export const sendList = (sessionId, data) =>
    executar("Lista", sessionId, data, (sock, jid) => {
        const mensagem = {
            listMessage: {
                title: data.title,
                description: data.description,
                buttonText: data.buttonText,
                footerText: data.footerText,
                listType: ListMessage.ListType.SINGLE_SELECT,
                sections: data.sections.map((secao) => ({
                    title: secao.title,
                    rows: secao.rows.map((linha) => ({
                        title: linha.title,
                        rowId: linha.rowId,
                        description: linha.description || "",
                    })),
                })),
            },
        };
        return enviarComPresenca(sock, jid, mensagem, atrasoDaRequisicao(data));
    });

// ------------------------------------------------------------ Botões (reply)

export const sendButton = (sessionId, data) =>
    executar("Botões", sessionId, data, async (sock, jid) => {
        const botoes = {
            contentText: data.text,
            footerText: data.footer,
            headerType: ButtonsMessage.HeaderType.EMPTY,
            buttons: data.buttons.map((botao) => ({
                buttonId: botao.buttonId,
                buttonText: { displayText: botao.buttonText.displayText },
                type: ButtonsMessage.Button.Type.RESPONSE,
            })),
        };

        // Cabeçalho opcional com mídia
        if (data.video) {
            botoes.headerType = ButtonsMessage.HeaderType.VIDEO;
            botoes.videoMessage = await enviarMidia(sock, "video", data.video);
        }
        if (data.image) {
            botoes.headerType = ButtonsMessage.HeaderType.IMAGE;
            botoes.imageMessage = await enviarMidia(sock, "image", data.image);
        }
        if (data.document) {
            botoes.headerType = ButtonsMessage.HeaderType.DOCUMENT;
            botoes.documentMessage = await enviarMidia(sock, "document", data.document);
        }

        return enviarComPresenca(sock, jid, { buttonsMessage: botoes }, atrasoDaRequisicao(data));
    });

// ------------------------------------------------- Mensagem interativa (flow)

export const sendinteractiveMessage = (sessionId, data) =>
    executar("Mensagem interativa", sessionId, data, async (sock, jid) => {
        const cabecalho = {
            title: data?.header?.title || "",
            subtitle: data?.header?.subtitle || "",
            hasMediaAttachment: false,
        };

        if (data.video) {
            cabecalho.hasMediaAttachment = true;
            cabecalho.videoMessage = await enviarMidia(sock, "video", data.video);
        }
        if (data.image) {
            cabecalho.hasMediaAttachment = true;
            cabecalho.imageMessage = await enviarMidia(sock, "image", data.image, { caption: undefined });
        }
        if (data.document) {
            cabecalho.hasMediaAttachment = true;
            cabecalho.documentMessage = await enviarMidia(sock, "document", data.document, {
                mimetype: data.document.mimetype || "application/octet-stream",
                fileName: data.document.fileName || "docs.docs",
            });
        }

        const buttons = data.buttons.map((botao) => ({
            "name": botao.name,
            "buttonParamsJson": parametrosDoBotao(botao),
        }));
        const codigos = buttons.filter((b) => b.name === "cta_copy").map((b) => JSON.parse(b.buttonParamsJson).copy_code);

        const mensagem = {
            interactiveMessage: {
                header: cabecalho,
                body: { text: textoComCodigos(data?.body?.text, codigos, data.copyInBody === true) },
                footer: { text: data?.footer?.text || "" },
                nativeFlowMessage: {
                    // messageVersion 1 é o valor do exemplo oficial da zapo (alguns clientes, como o iOS, podem
                    // ignorar os botões sem ele). Para testar sem o campo, envie "messageVersion": null no corpo.
                    ...(data.messageVersion === null ? {} : { messageVersion: data.messageVersion ?? 1 }),
                    // Opcional: parâmetros extras do fluxo, repassados como vierem ("messageParamsJson").
                    ...(data.messageParamsJson !== undefined
                        ? { messageParamsJson: typeof data.messageParamsJson === "string" ? data.messageParamsJson : JSON.stringify(data.messageParamsJson) }
                        : {}),
                    buttons,
                },
            }
        };

        return enviarComPresenca(sock, jid, comEnvelope(mensagem, data), atrasoDaRequisicao(data), data?.bizBot === true);
    });

// ----------------------------------------------------------------- Carrossel

/** Converte uma ação do card do carrossel no botão de native flow correspondente. */
function botaoDaAcao(acao, varios = false) {
    const json = (objeto) => JSON.stringify(objeto);
    switch (acao.type) {
        case "reply":
            return { name: "quick_reply", buttonParamsJson: json({ display_text: acao.text, id: acao.id }) };
        case "url":
            return { name: "cta_url", buttonParamsJson: json({ display_text: acao.text, url: acao.url }) };
        case "call":
            return { name: "cta_call", buttonParamsJson: json({ display_text: acao.text, phone_number: acao.phone }) };
        case "copy":
            // O cliente (principalmente iOS) espera o "id" nos parâmetros do botão de copiar.
            return { name: "cta_copy", buttonParamsJson: json(parametrosCopiar({ display_text: acao.text, id: acao.id || undefined, copy_code: acao.code })) };
        case "list":
            return {
                name: "single_select",
                buttonParamsJson: json({
                    title: acao.title,
                    sections: (acao.sections || []).map((secao) => ({
                        title: secao.title,
                        rows: (secao.rows || []).map((linha) => ({ header: linha.header || "", title: linha.title, description: linha.description || "", id: linha.id ?? linha.rowId })),
                    })),
                    // Com mais de um botão no card o WhatsApp precisa desta marca para abrir a lista.
                    ...(varios ? { has_multiple_buttons: true } : {}),
                }),
            };
        default:
            throw new Error(`Tipo de ação inválido: ${acao.type}`);
    }
}

export const sendCarousel = (sessionId, data) =>
    executar("Carrossel", sessionId, data, async (sock, jid) => {
        const cards = await Promise.all(
            data.carousel.map(async (item) => {
                if (!item.image && !item.video && !item.document) {
                    throw new Error("Cada card deve conter uma midia image|video|document.");
                }

                const cabecalho = { title: item.title, hasMediaAttachment: true };
                if (item.video) {
                    cabecalho.hasMediaAttachment = true;
                    cabecalho.videoMessage = await enviarMidia(sock, "video", item.video);
                }
                if (item.image) {
                    cabecalho.hasMediaAttachment = true;
                    cabecalho.imageMessage = await enviarMidia(sock, "image", item.image, { caption: undefined });
                }

                const codigos = item.actions.filter((acao) => acao.type === "copy").map((acao) => String(acao.code ?? ""));
                return {
                    header: cabecalho,
                    body: { text: textoComCodigos(item.description, codigos, data.copyInBody === true) },
                    footer: { text: item.footer || "" },
                    nativeFlowMessage: { messageVersion: 1, buttons: item.actions.map((acao) => botaoDaAcao(acao, item.actions.length > 1)) },
                };
            }),
        );

        const mensagem = {
            interactiveMessage: {
                body: { text: data.text || "" },
                footer: { text: data.footer?.text || "" },
                // A zapo só monta o nó <biz> (exigido pelo celular) quando há nativeFlowMessage no nível superior.
                nativeFlowMessage: { messageVersion: 1, buttons: [] },
                carouselMessage: {
                    messageVersion: 1,
                    carouselCardType: 1,
                    cards
                },
            }
        };

        return enviarComPresenca(sock, jid, comEnvelope(mensagem, data), atrasoDaRequisicao(data), data?.bizBot === true);
    });
