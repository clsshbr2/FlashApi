/**
 * Página /manager/websocket: mostra os eventos da API em tempo real.
 * Tudo que vem dos eventos é escrito com textContent (o conteúdo das mensagens é de terceiros).
 */
(() => {
  const LIMITE = 300;
  const LIMITE_JSON = 20000;
  const el = (id) => document.getElementById(id);
  const seletorSessao = el("sessao");
  const filtro = el("evento");
  const busca = el("busca");
  const lista = el("lista");

  let ws;
  let reconectar;
  let pausado = false;
  let ignorados = 0;
  let total = 0;

  const urlWs = (caminho) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${caminho}`;
  el("endereco").textContent = urlWs("/ws");
  document.querySelector(".ws-url").textContent = urlWs("/ws");

  function estado(texto, classe) {
    el("estado").textContent = texto;
    el("ponto").className = `ws-dot ${classe || ""}`;
  }

  function atualizarContador() {
    el("contador").textContent = `${total} eventos${ignorados ? ` (${ignorados} ignorados na pausa)` : ""}`;
    el("vazio").hidden = lista.childElementCount > 0;
  }

  function visivel(item) {
    const termo = busca.value.trim().toLowerCase();
    return (!filtro.value || item.dataset.evento === filtro.value) && (!termo || item.dataset.texto.includes(termo));
  }

  const aplicarFiltros = () => {
    for (const item of lista.children) item.hidden = !visivel(item);
  };

  function registrarTipo(nome) {
    if ([...filtro.options].some((o) => o.value === nome)) return;
    filtro.add(new Option(nome, nome));
  }

  function novo(tag, classe, texto) {
    const e = document.createElement(tag);
    if (classe) e.className = classe;
    if (texto !== undefined) e.textContent = texto;
    return e;
  }

  function adicionar(msg) {
    total += 1;
    registrarTipo(msg.event);
    const json = JSON.stringify(msg, null, 2);

    const item = novo("details", "ws-item");
    item.dataset.evento = msg.event;
    item.dataset.texto = json.slice(0, LIMITE_JSON).toLowerCase();

    const titulo = novo("summary");
    titulo.append(
      novo("span", "ws-time", String(msg.timestamp || "").split(" ")[1] || ""),
      novo("span", "ws-name", msg.event),
      novo("span", "ws-session", seletorSessao && seletorSessao.value === "*" ? msg.sessionId : ""),
    );

    const copiar = novo("button", "btn btn-sm btn-outline-secondary ws-copy", "Copiar JSON");
    copiar.type = "button";
    copiar.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(json);
        copiar.textContent = "Copiado";
      } catch {
        copiar.textContent = "Não foi possível copiar";
      }
    });

    const corpo = json.length > LIMITE_JSON ? `${json.slice(0, LIMITE_JSON)}\n… (cortado na tela; use Copiar JSON)` : json;
    item.append(titulo, copiar, novo("pre", "", corpo));
    item.hidden = !visivel(item);
    lista.prepend(item);
    while (lista.childElementCount > LIMITE) lista.lastElementChild.remove();
    atualizarContador();
  }

  function conectar() {
    clearTimeout(reconectar);
    const sessao = seletorSessao ? `?sessao=${encodeURIComponent(seletorSessao.value)}` : "";
    const atual = new WebSocket(urlWs(`/ws/monitor${sessao}`));
    ws = atual;
    estado("Conectando…");

    atual.onmessage = (evento) => {
      let msg;
      try {
        msg = JSON.parse(evento.data);
      } catch {
        return;
      }
      if (msg.type === "welcome") return estado("Conectado", "ok");
      if (msg.type !== "event") return;
      if (pausado) {
        ignorados += 1;
        return atualizarContador();
      }
      adicionar(msg);
    };

    atual.onclose = () => {
      if (ws !== atual) return;
      estado("Desconectado. Tentando de novo… (se persistir, entre novamente no painel)", "erro");
      reconectar = setTimeout(conectar, 3000);
    };
  }

  seletorSessao?.addEventListener("change", () => {
    const anterior = ws;
    ws = null;
    anterior?.close();
    conectar();
  });
  filtro.addEventListener("change", aplicarFiltros);
  busca.addEventListener("input", aplicarFiltros);
  el("pausar").addEventListener("click", (evento) => {
    pausado = !pausado;
    evento.target.textContent = pausado ? "Continuar" : "Pausar";
    evento.target.setAttribute("aria-pressed", String(pausado));
  });
  el("limpar").addEventListener("click", () => {
    lista.replaceChildren();
    total = 0;
    ignorados = 0;
    atualizarContador();
  });

  conectar();
})();
