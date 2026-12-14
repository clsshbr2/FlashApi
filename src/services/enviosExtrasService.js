/**
 * Envios sem construtor pronto na zapo (PIX, cobrança, localização ao vivo, convite de grupo,
 * produto, pedido etc.), montados em proto puro conforme https://zapo.to/en/guides/raw-sends.
 */
import { proto } from "zapo-js";
import { enviarComPresenca, enviarMidia, executar, erroAmigavel, atrasoDaRequisicao } from "./buttonsService.js";

const { OrderMessage, ProtocolMessage } = proto.Message;
const TIPOS_CHAVE_PIX = ["EVP", "EMAIL", "PHONE", "CPF", "CNPJ"];
const DURACOES_TEMPORARIAS = [0, 86400, 604800, 7776000];

/** Campos obrigatórios do corpo da requisição. */
function exigir(data, ...campos) {
    const faltando = campos.filter((campo) => data[campo] === undefined || data[campo] === null || data[campo] === "");
    if (faltando.length) throw erroAmigavel(`Informe: ${faltando.join(", ")}`);
}

/** Valor em reais (10.5 ou "10,50") para número; recusa texto inválido e negativos. */
function numero(valor, campo) {
    const n = typeof valor === "string" ? Number(valor.replace(",", ".")) : Number(valor);
    if (!Number.isFinite(n) || n < 0) throw erroAmigavel(`"${campo}" precisa ser um número válido.`);
    return n;
}

/** Formato de dinheiro dos cartões de pagamento: centavos + divisor. */
const centavos = (reais) => ({ value: Math.round(reais * 100), offset: 100 });

/** Segundos (unix) daqui a N dias; usado na validade dos convites. */
const daquiA = (dias) => Math.floor(Date.now() / 1000) + dias * 86400;

/** Executa o envio de um proto montado a partir do corpo da requisição. */
const enviar = (nome, sessionId, data, montar) =>
    executar(nome, sessionId, data, async (sock, jid) => {
        const mensagem = await montar(sock, jid);
        return enviarComPresenca(sock, jid, mensagem, atrasoDaRequisicao(data));
    });

// ---------------------------------------------------------------- Pagamentos

/** Dados da chave PIX no formato usado dentro de "payment_settings". */
function configuracaoPix(data) {
    exigir(data, "key", "keyType", "merchantName");
    const tipo = String(data.keyType).toUpperCase();
    if (!TIPOS_CHAVE_PIX.includes(tipo)) throw erroAmigavel(`"keyType" deve ser um destes: ${TIPOS_CHAVE_PIX.join(", ")}`);
    return [{
        type: "pix_static_code",
        pix_static_code: { merchant_name: String(data.merchantName), key: String(data.key), key_type: tipo },
    }];
}

/** Itens da cobrança; sem "items" vira um item único com o valor informado. */
function itensDaCobranca(data) {
    const itens = Array.isArray(data.items) && data.items.length
        ? data.items
        : [{ name: data.itemName || "Pagamento", amount: data.amount ?? 0, quantity: 1 }];
    return itens.map((item) => ({
        name: String(item.name || "Item"),
        amount: centavos(numero(item.amount ?? 0, "items.amount")),
        quantity: Math.max(1, Math.trunc(numero(item.quantity ?? 1, "items.quantity"))),
    }));
}

const somar = (itens) => itens.reduce((total, item) => total + item.amount.value * item.quantity, 0);

const cartao = (nome, parametros, extras = {}) => ({
    interactiveMessage: {
        ...extras,
        nativeFlowMessage: { messageVersion: 1, buttons: [{ name: nome, buttonParamsJson: JSON.stringify(parametros) }] },
    },
});

/** Cartão com a chave PIX (botão de copiar a chave). */
export const sendPix = (sessionId, data) =>
    enviar("PIX", sessionId, data, () => {
        const pagamento = configuracaoPix(data);
        const itens = itensDaCobranca(data);
        const total = { value: somar(itens), offset: 100 };
        return cartao("payment_info", {
            currency: data.currency || "BRL",
            total_amount: total,
            reference_id: String(data.referenceId || `PIX${Date.now()}`),
            type: "physical-goods",
            order: {
                status: "pending",
                subtotal: total,
                order_type: "ORDER",
                items: itens.map((item) => ({ ...item, sale_amount: item.amount })),
            },
            payment_settings: pagamento,
            share_payment_status: false,
            is_soft_deleted: false,
            referral: "chat_attachment",
        });
    });

/** Cartão de cobrança (pedido com itens e total) pago por PIX. */
export const sendPaymentRequest = (sessionId, data) =>
    enviar("cobrança", sessionId, data, () => {
        const pagamento = configuracaoPix(data);
        const itens = itensDaCobranca(data);
        const subtotal = somar(itens);
        const desconto = Math.round(numero(data.discount ?? 0, "discount") * 100);
        if (subtotal - desconto <= 0) throw erroAmigavel("O total da cobrança precisa ser maior que zero.");
        return cartao("review_and_pay", {
            currency: data.currency || "BRL",
            reference_id: String(data.referenceId || `PED${Date.now()}`),
            type: "physical-goods",
            total_amount: { value: subtotal - desconto, offset: 100 },
            payment_settings: pagamento,
            order: {
                status: "payment_requested",
                subtotal: { value: subtotal, offset: 100 },
                order_type: "ORDER",
                items: itens,
                ...(desconto ? { discount: { value: desconto, offset: 100 } } : {}),
            },
            ...(data.note ? { additional_note: String(data.note) } : {}),
        }, { body: { text: data.text || "" }, footer: { text: data.footer || "" } });
    });

// ---------------------------------------------------------------- Outros tipos

export const sendLiveLocation = (sessionId, data) =>
    enviar("localização ao vivo", sessionId, data, () => {
        exigir(data, "latitude", "longitude");
        return {
            liveLocationMessage: {
                degreesLatitude: Number(data.latitude),
                degreesLongitude: Number(data.longitude),
                accuracyInMeters: Number(data.accuracy ?? 10),
                speedInMps: Number(data.speed ?? 0),
                caption: data.caption || "",
                sequenceNumber: Number(data.sequence ?? Date.now()),
            },
        };
    });

/** Cartão de convite de grupo; sem "inviteCode"/"groupName" busca no próprio grupo (precisa ser admin). */
export const sendGroupInvite = (sessionId, data) =>
    enviar("convite de grupo", sessionId, data, async (sock) => {
        exigir(data, "groupJid");
        const inviteCode = data.inviteCode || await sock.groupInviteCode(data.groupJid);
        const groupName = data.groupName || (await sock.groupMetadata(data.groupJid)).subject;
        return {
            groupInviteMessage: {
                groupJid: data.groupJid,
                inviteCode,
                inviteExpiration: daquiA(numero(data.expirationDays ?? 3, "expirationDays")),
                groupName,
                caption: data.caption || "",
            },
        };
    });

export const sendProduct = (sessionId, data) =>
    enviar("produto", sessionId, data, async (sock) => {
        exigir(data, "businessOwnerJid", "product");
        const p = data.product;
        exigir(p, "productId", "title", "image");
        return {
            productMessage: {
                businessOwnerJid: data.businessOwnerJid,
                body: data.body || "",
                footer: data.footer || "",
                product: {
                    productId: String(p.productId),
                    title: p.title,
                    description: p.description || "",
                    currencyCode: p.currency || "BRL",
                    priceAmount1000: Math.round(numero(p.price ?? 0, "product.price") * 1000),
                    retailerId: p.retailerId || "",
                    url: p.url || "",
                    productImage: await enviarMidia(sock, "image", p.image),
                },
            },
        };
    });

export const sendOrder = (sessionId, data) =>
    enviar("pedido", sessionId, data, () => {
        exigir(data, "orderId", "title", "sellerJid", "total");
        const status = String(data.status || "INQUIRY").toUpperCase();
        if (OrderMessage.OrderStatus[status] === undefined) throw erroAmigavel('"status" deve ser INQUIRY, ACCEPTED ou DECLINED.');
        return {
            orderMessage: {
                orderId: String(data.orderId),
                orderTitle: data.title,
                itemCount: Math.trunc(numero(data.itemCount ?? 1, "itemCount")),
                status: OrderMessage.OrderStatus[status],
                surface: OrderMessage.OrderSurface.CATALOG,
                sellerJid: data.sellerJid,
                totalAmount1000: Math.round(numero(data.total, "total") * 1000),
                totalCurrencyCode: data.currency || "BRL",
                message: data.message || "",
            },
        };
    });

export const sendNewsletterAdminInvite = (sessionId, data) =>
    enviar("convite de administrador de canal", sessionId, data, () => {
        exigir(data, "newsletterJid", "newsletterName");
        return {
            newsletterAdminInviteMessage: {
                newsletterJid: data.newsletterJid,
                newsletterName: data.newsletterName,
                caption: data.caption || "",
                inviteExpiration: daquiA(numero(data.expirationDays ?? 7, "expirationDays")),
            },
        };
    });

export const sendRequestPhoneNumber = (sessionId, data) =>
    enviar("pedido de número", sessionId, data, () => ({ requestPhoneNumberMessage: {} }));

/** Liga/desliga mensagens temporárias em conversa individual (grupos usam /group/ephemeral). */
export const sendDisappearing = (sessionId, data) =>
    enviar("mensagens temporárias", sessionId, data, (sock, jid) => {
        exigir(data, "expiration");
        const segundos = Number(data.expiration);
        if (!DURACOES_TEMPORARIAS.includes(segundos)) throw erroAmigavel(`"expiration" deve ser um destes: ${DURACOES_TEMPORARIAS.join(", ")}`);
        if (jid.endsWith("@g.us")) throw erroAmigavel("Para grupos use a rota /group/ephemeral.");
        return { protocolMessage: { type: ProtocolMessage.Type.EPHEMERAL_SETTING, ephemeralExpiration: segundos } };
    });

/** Envio livre: "message" é um proto.IMessage em JSON, para o que ainda não tem rota própria. */
export const sendProto = (sessionId, data) =>
    enviar("proto", sessionId, data, () => {
        const mensagem = data.message;
        if (!mensagem || typeof mensagem !== "object" || Array.isArray(mensagem) || !Object.keys(mensagem).length) {
            throw erroAmigavel('Informe "message" com o proto a enviar.');
        }
        // fromObject aceita enums como texto e bytes em base64, como no JSON do webhook
        return proto.Message.fromObject ? proto.Message.fromObject(mensagem) : mensagem;
    });
