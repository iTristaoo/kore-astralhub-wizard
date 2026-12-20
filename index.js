// AstralHub Bridge · plugin Kore que adiciona o AstralHub como provider do
// OpenCode em 1 clique: lê o config atual via opencode:///api/config, faz
// merge do bloco "astralhub" (com todos os modelos do AstralHub ao vivo) e
// escreve de volta via opencode:///api/experimental/fs/write.
//
// O protocolo opencode:// é registrado pelo Kore como CORS-enabled e
// authenticated (ver desktop-DzHXYLI2.js no app.asar). Esse é o mesmo canal
// que a UI oficial do Kore usa pra falar com o OpenCode in-process.
//
// Falar com o AstralHub do browser é limitado a rotas sem check de Origin:
//   /live, /health, /v1/models → funcionam
//   /api/* (admin)             → bloqueados (não dá pra criar contas daqui)

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const OPENCODE_BASE = "opencode:///api";
  const POLL_INTERVAL = 20000;
  const PROVIDER_ID = "astralhub";

  const PROVIDER_LABEL = {
    nvidia: "NVIDIA NIM",
    opencode: "OpenCode",
    tokenharbor: "TokenHarbor",
    sandbase: "SandBase",
    tokenrouter: "TokenRouter",
    numes: "Numes.ai",
    ccode: "CCode",
  };

  const state = {
    online: false,           // AstralHub respondendo
    health: null,            // /health do AstralHub
    models: [],              // /v1/models do AstralHub
    installed: false,        // provider astralhub já está no opencode.json
    installedModelCount: 0,  // quantos modelos estão no opencode.json
    configPath: null,        // path do opencode.json (vindo do OpenCode)
    pollTimer: null,
    lastError: null,         // string com último erro de install/sync
  };

  let fabEl = null;
  let backdropEl = null;
  let bodyEl = null;
  let activeTab = "install";

  const kore = window.Kore || {};
  const toast = (msg, ms) => (kore.toast ? kore.toast(msg, ms || 3500) : console.log("[astral]", msg));

  // ========================================================================
  // Clientes HTTP
  // ========================================================================

  // Fetch pro AstralHub (localhost:4319). NUNCA manda Content-Type em GET:
  // o AstralHub dispararia preflight OPTIONS e retorna 403 em algumas rotas.
  async function astralGet(path, timeout = 6000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(ASTRAL_BASE + path, { signal: ctrl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  // GET no OpenCode in-process via opencode:// (CORS-enabled no Kore).
  async function ocGet(path, query = {}) {
    const url = new URL(OPENCODE_BASE + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v != null) url.searchParams.set(k, String(v));
    }
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`opencode GET ${path} → HTTP ${res.status}`);
    return await res.json();
  }

  // POST binário no OpenCode (usa octet-stream pra file.write).
  async function ocWriteFile(absolutePath, contentText) {
    const url = new URL(OPENCODE_BASE + "/experimental/fs/write");
    // location[directory] = "/" + path absoluto permite escrever qualquer path.
    url.searchParams.set("location[directory]", "/");
    url.searchParams.set("path", absolutePath);
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new TextEncoder().encode(contentText),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`opencode fs.write → HTTP ${res.status} ${txt.slice(0, 200)}`);
    }
    return true;
  }

  // ========================================================================
  // Detecção de estado (AstralHub + opencode.json)
  // ========================================================================

  async function detectAstralHub() {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(ASTRAL_BASE + "/live", { signal: ctrl.signal });
      clearTimeout(t);
      state.online = res.ok;
    } catch {
      state.online = false;
    }
    return state.online;
  }

  async function readOpenCodeConfig() {
    // Retorna { path, info } do Document global, ou null se não deu pra ler.
    try {
      const entries = await ocGet("/config");
      if (!Array.isArray(entries)) return null;
      // Pegamos o último Document (mais alta precedência — é o global do usuário).
      const docs = entries.filter((e) => e && e.type === "document" && e.path);
      if (!docs.length) return null;
      const doc = docs[docs.length - 1];
      return { path: doc.path, info: (doc.info && typeof doc.info === "object") ? doc.info : {} };
    } catch (e) {
      return null;
    }
  }

  async function refreshState() {
    await detectAstralHub();
    if (state.online) {
      try { state.health = await astralGet("/health"); } catch { state.health = null; }
      try {
        const m = await astralGet("/v1/models");
        state.models = Array.isArray(m && m.data) ? m.data : [];
      } catch { state.models = []; }
    } else {
      state.health = null;
      state.models = [];
    }

    // Lê opencode.json pra saber se astralhub já está instalado.
    const cfg = await readOpenCodeConfig();
    if (cfg) {
      state.configPath = cfg.path;
      const providers = (cfg.info && cfg.info.providers) || {};
      const existing = providers[PROVIDER_ID];
      state.installed = !!(existing && typeof existing === "object");
      state.installedModelCount = state.installed && existing.models && typeof existing.models === "object"
        ? Object.keys(existing.models).length
        : 0;
    } else {
      state.configPath = null;
      state.installed = false;
      state.installedModelCount = 0;
    }
  }

  // ========================================================================
  // Build / install do provider
  // ========================================================================

  function buildProviderBlock() {
    const models = {};
    for (const m of state.models) {
      if (!m || !m.id) continue;
      const owner = m.owned_by || m.provider;
      const name = m.name || m.id;
      const label = owner && PROVIDER_LABEL[owner];
      models[m.id] = label ? { name: `${name} (${label})` } : { name };
    }
    return {
      name: "AstralHub (Kore)",
      package: "@ai-sdk/openai-compatible",
      settings: {
        baseURL: `${ASTRAL_BASE}/v1`,
        apiKey: "astral-local",
      },
      models,
    };
  }

  // Tenta instalar via opencode:///api/* (só funciona em dev/local builds do Kore —
  // no release atual a feature "opencode_api" tá off, então cai no fallback).
  async function tryAutoInstall() {
    const cfg = await readOpenCodeConfig();
    if (!cfg) return null; // sem acesso → cai no fallback manual
    const newInfo = deepClone(cfg.info);
    if (!newInfo.providers || typeof newInfo.providers !== "object") newInfo.providers = {};
    const newBlock = buildProviderBlock();
    const prev = newInfo.providers[PROVIDER_ID];
    if (prev && prev.settings && typeof prev.settings.apiKey === "string" && prev.settings.apiKey.trim()) {
      newBlock.settings.apiKey = prev.settings.apiKey;
    }
    newInfo.providers[PROVIDER_ID] = newBlock;
    const text = JSON.stringify(newInfo, null, 2) + "\n";
    try {
      await ocWriteFile(cfg.path, text);
      return { path: cfg.path, modelsCount: Object.keys(newBlock.models).length };
    } catch {
      return null;
    }
  }

  // Snippet pra colar dentro de "providers": {…} no opencode.json.
  function configSnippetAsText() {
    return JSON.stringify({ [PROVIDER_ID]: buildProviderBlock() }, null, 2);
  }

  async function copyConfigSnippet() {
    const text = configSnippetAsText();
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function deepClone(obj) {
    try { return structuredClone(obj); } catch {}
    return JSON.parse(JSON.stringify(obj));
  }

  // ========================================================================
  // openExternal (Kore daemon abre no browser do SO)
  // ========================================================================

  async function openExternal(url) {
    const base = (kore && kore.apiBase) || "http://127.0.0.1:41990";
    try {
      const res = await fetch(base + "/api/open-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
    } catch (e) {
      try { window.open(url, "_blank", "noopener,noreferrer"); } catch {}
      toast("Não consegui abrir. Copie: " + url.slice(0, 60) + "…", 6000);
    }
  }

  // ========================================================================
  // UI · FAB
  // ========================================================================

  function mountFab() {
    if (fabEl) return;
    fabEl = document.createElement("button");
    fabEl.id = "astral-fab";
    fabEl.type = "button";
    fabEl.innerHTML = '<span class="astral-fab-logo">A</span><span>AstralHub</span><span class="astral-dot"></span>';
    fabEl.onclick = openModal;
    document.body.appendChild(fabEl);
    if (typeof kore.registerCleanup === "function") {
      kore.registerCleanup(() => {
        try { fabEl && fabEl.remove(); } catch {}
        try { backdropEl && backdropEl.remove(); } catch {}
        if (state.pollTimer) clearInterval(state.pollTimer);
      });
    }
  }

  function updateFabStatus() {
    if (!fabEl) return;
    fabEl.classList.toggle("astral-online", state.online);
    fabEl.title = state.online
      ? `AstralHub online · ${state.models.length} modelos`
      : "AstralHub offline";
  }

  // ========================================================================
  // Modal + abas
  // ========================================================================

  // SVG icons (sem emoji — segue o padrao Kore)
  const ICONS = {
    install: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    models:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
    guide:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    status:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    close:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    external:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    refresh: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  };

  const TABS = [
    { id: "install", label: "Instalar", icon: ICONS.install },
    { id: "models",  label: "Modelos",  icon: ICONS.models  },
    { id: "guide",   label: "Guia",     icon: ICONS.guide   },
    { id: "status",  label: "Status",   icon: ICONS.status  },
  ];

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-side">
        <div class="astral-brand">
          <div class="astral-logo">A</div>
          <div class="astral-brand-name">AstralHub</div>
          <div class="astral-brand-ver">v1.7</div>
        </div>
        <div class="astral-side-nav">
          ${TABS.map(t => `
            <button class="astral-side-btn" data-tab="${t.id}" type="button">
              <span class="astral-side-icon">${t.icon}</span>
              <span>${t.label}</span>
            </button>
          `).join("")}
        </div>

        <div class="astral-side-status" id="astral-side-status"></div>

        <div class="astral-side-foot">
          <div class="astral-side-foot-row">
            <span class="astral-side-foot-tag">por</span>
            <strong>iTristaoo</strong>
          </div>
          <a href="#" data-action="open-repo" class="astral-side-foot-link">
            <span>Repositório</span>
            ${ICONS.external}
          </a>
        </div>
      </div>
      <div class="astral-main">
        <div class="astral-main-head">
          <div>
            <h2 id="astral-main-title">Instalar</h2>
            <small id="astral-main-sub">Adicione o AstralHub como provider do OpenCode</small>
          </div>
          <button class="astral-close" type="button" aria-label="Fechar">${ICONS.close}</button>
        </div>
        <div class="astral-scroll" id="astral-body"></div>
      </div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-side-btn")) {
      btn.onclick = () => { activeTab = btn.dataset.tab; render(); };
    }
    const repoLink = modal.querySelector('[data-action="open-repo"]');
    if (repoLink) repoLink.onclick = (e) => { e.preventDefault(); openExternal("https://github.com/iTristaoo/kore-astralhub-wizard"); };

    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  const TAB_TITLES = {
    install: ["Instalar", "Adicione o AstralHub como provider do OpenCode"],
    models:  ["Modelos", "Catálogo ao vivo do AstralHub local"],
    guide:   ["Guia", "Configurar contas, WARP e combos no AstralHub"],
    status:  ["Status", "Diagnóstico do AstralHub e do OpenCode"],
  };

  function closeModal() {
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    const sides = backdropEl.querySelectorAll(".astral-side-btn");
    for (const t of sides) t.setAttribute("aria-selected", String(t.dataset.tab === activeTab));

    const [title, sub] = TAB_TITLES[activeTab] || ["AstralHub Bridge", ""];
    const titleEl = backdropEl.querySelector("#astral-main-title");
    const subEl = backdropEl.querySelector("#astral-main-sub");
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;

    renderSideStatus();

    if (!state.online && activeTab !== "install") {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "install") { bodyEl.innerHTML = renderInstall(); bindInstallActions(); return; }
    if (activeTab === "models")  { bodyEl.innerHTML = renderModels();  bindModelsActions();  return; }
    if (activeTab === "guide")   { bodyEl.innerHTML = renderGuide();   bindGuideActions();   return; }
    if (activeTab === "status")  { bodyEl.innerHTML = renderStatus();  bindStatusActions();  return; }
  }

  // ---- Guia (PT-BR) ----
  function renderGuide() {
    const providers = [
      {
        id: "opencode",
        name: "OpenCode",
        signup: "https://opencode.ai/console/",
        create: "Login com Google (recomendado). Crie as contas no site antes de adicionar ao AstralHub.",
        recommended: 4,
        max: 6,
        strategy: "fallback",
        quota: "Cota diária individual por conta; reseta 24h após atingir o limite.",
        routing: "Conta 1 direta + contas 2–6 em WARP 1–5 (uma rota diferente por conta).",
        tip: "Fallback: queima a conta 1 antes de tocar nas reservas. Não passe de 6 contas — acima do limite o provider pode detectar abuso e bloquear seu acesso por vários dias.",
      },
      {
        id: "tokenharbor",
        name: "TokenHarbor",
        signup: "https://tokenharbor.ai",
        create: "Login com Google — único método funcional no momento.",
        recommended: 5,
        max: 7,
        strategy: "round-robin",
        quota: "Cota semanal grande, reset a cada 7 dias.",
        routing: "3 contas diretas + 4 contas em WARP 1–4.",
        tip: "Round-robin distribui a carga entre as 5 contas e dura a semana inteira. Acima de 7 contas o provider pode desativar contas e marcar seu IP/fingerprint em blacklist.",
      },
      {
        id: "nvidia",
        name: "NVIDIA NIM (build.nvidia.com)",
        signup: "https://build.nvidia.com/",
        create: "Cadastro com e-mail + senha e confirmação por telefone (único método atual).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "40 requests/min por API key.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Round-robin resolve o teto de 40/min. Até 3 contas é tranquilo; acima disso começa o risco de bloqueio. Modelos Nemotron, Inkling e Minimax vêm daqui.",
      },
      {
        id: "sandbase",
        name: "SandBase",
        signup: "https://www.sandbase.ai",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "Cota diária gratuita generosa.",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback: usa a conta 1 até quebrar e só então vai pras reservas. Não passe de 4 contas — não é necessário e aumenta o risco de bloqueio.",
      },
      {
        id: "tokenrouter",
        name: "TokenRouter",
        signup: "https://www.tokenrouter.com",
        create: "Login com Google (recomendado).",
        recommended: 2,
        max: 3,
        strategy: "round-robin",
        quota: "Cota diária gratuita bem generosa.",
        routing: "Conta 1 direta + contas 2–3 em WARP 1–2.",
        tip: "Com 2 contas em round-robin você raramente bate o teto. Acima do recomendado há risco de ban por atividade abusiva.",
      },
      {
        id: "numes",
        name: "Numes.ai",
        signup: "https://numes.ai",
        create: "Login com Google.",
        recommended: 1,
        max: 2,
        strategy: "fallback",
        quota: "Incerta — provider extremamente instável.",
        routing: "Conta 1 direta + conta 2 em WARP 1.",
        tip: "Use como último recurso no combo. Não passe de 2 contas — acima do máximo há risco de ban.",
      },
      {
        id: "ccode",
        name: "CCode",
        signup: "https://ccode.si",
        create: "Login com GitHub (único método funcional — sem GitHub não recebe o saldo mensal).",
        recommended: 2,
        max: 4,
        strategy: "fallback",
        quota: "US$ 10/mês por conta (US$ 2 a cada 5h, US$ 5/semana, US$ 10/mês).",
        routing: "Conta 1 direta + contas 2–4 em WARP 1–3.",
        tip: "Fallback com no máximo 4 contas. Em testes, passar do máximo causou blacklist permanente do fingerprint e da faixa de IP.",
      },
    ];

    const faq = [
      {
        q: "O que eu preciso fazer para usar no Kore?",
        tag: "comece aqui",
        a: `<p>O plugin só conecta o AstralHub ao OpenCode — <strong>ele não vem com cota pronta</strong>. Você precisa <strong>configurar as contas dos provedores no AstralHub</strong> (criar as contas, adicionar cada uma e atribuir uma rota), porque é de lá que sai toda a quota. Sem contas configuradas o <code>/v1/models</code> fica vazio e nada aparece no seletor do OpenCode.</p>
            <p>Depois de configurar as contas, volte na aba <strong>Instalar</strong> e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra regravar o <code>opencode.json</code> com os modelos novos.</p>`,
      },
      {
        q: "Como eu configuro as contas?",
        tag: "contas & rotas",
        a: `<p>Na interface do AstralHub, para <strong>cada provedor</strong>:</p>
            <ol class="astral-guide-ol">
              <li>Crie a conta no site do provedor (o método recomendado está em cada cartão abaixo).</li>
              <li>Adicione a conta no AstralHub e escolha a <strong>estratégia de uso</strong>: <em>round-robin</em> (alterna as contas) ou <em>fallback</em> (só vai pra próxima quando a atual quebra).</li>
              <li>Atribua uma <strong>rota de requisição</strong> por conta — <em>Direta</em> ou <em>WARP 1–5</em> — seguindo o mapa do cartão. Nunca duas contas do mesmo provedor na mesma rota.</li>
              <li>Clique em <strong>Test</strong> na conta: se ficar verde, está ativa.</li>
            </ol>
            <p>Respeite o número máximo de contas de cada provedor: passar do máximo é a principal causa de flag, restrição e ban. Quando todas as contas de um provedor baterem o limite, pare — não adicione mais contas.</p>`,
      },
      {
        q: "Como posso aumentar o meu tempo de uso?",
        tag: "combos",
        a: `<p>Use os <strong>Combos</strong> do AstralHub: um combo junta vários modelos/contas atrás de um único nome de modelo (um "modelo virtual"). Ao escolher esse nome no OpenCode, o AstralHub distribui as requisições entre os membros do combo conforme a estratégia:</p>
            <ul class="astral-guide-ul">
              <li><strong>Round-robin</strong> — alterna entre todos os membros (recomendado). Multiplica a cota efetiva: 3 contas × 1000 req = 3000 req.</li>
              <li><strong>Fallback</strong> — usa o primeiro até quebrar e passa pro próximo; preserva as reservas.</li>
            </ul>
            <p>Monte um combo em <strong>round-robin</strong> juntando provedores com cotas complementares (ex.: TokenHarbor semanal + NVIDIA 40 req/min + TokenRouter diária). Assim nenhuma conta carrega o tráfego sozinha e o tempo de uso sobe bastante.</p>`,
      },
      {
        q: "O uso é infinito?",
        tag: "expectativa real",
        a: `<p><strong>Não.</strong> O AstralHub não foi feito pra entregar uma falsa promessa de uso infinito — isso seria totalmente instável e só causa dor de cabeça e estresse. Ele foi construído pra te dar uma experiência <strong>estável, sem quedas repentinas</strong>, aproveitando ao máximo o tempo de uso sem sofrer com limites pequenos.</p>
            <p>Tempo médio de uso configurando <strong>todos os provedores</strong> como está neste guia e usando os <strong>Combos</strong> nativos do app: <strong>8–12 horas</strong>.</p>`,
      },
      {
        q: "Para usar o plugin eu preciso do AstralHub instalado?",
        tag: "requisito",
        a: `<p><strong>Sim.</strong> O plugin não substitui o AstralHub — é preciso tê-lo instalado no mesmo computador e <strong>mantê-lo em execução</strong> em <code>127.0.0.1:4319</code> para o OpenCode/Kore conseguir falar com os modelos. Se o AstralHub fechar, o plugin fica offline e as requisições falham.</p>`,
      },
      {
        q: "Preciso do aplicativo Cloudflare One Client para usar o WARP?",
        tag: "atenção",
        a: `<p><strong>Não.</strong> A conexão WARP foi integrada nativamente ao AstralHub — cada sandbox tem a própria saída, isolada, e não altera o sistema. <strong>Não deixe o aplicativo da Cloudflare aberto</strong>: ele ocupa a porta que o WARP nativo do AstralHub usa, e a conexão fica bloqueada porque a porta já está em uso. Use só o AstralHub.</p>`,
      },
    ];

    const faqCards = faq.map((f) => `
      <details class="astral-guide-provider">
        <summary>
          <strong>${escapeHtml(f.q)}</strong>
          <span class="astral-tag astral-tag-ghost">${escapeHtml(f.tag)}</span>
        </summary>
        <div class="astral-guide-provider-body">${f.a}</div>
      </details>
    `).join("");

    const providerCards = providers.map((p) => `
      <details class="astral-guide-provider">
        <summary>
          <span class="astral-guide-dot" style="background: ${providerColor(p.id)}"></span>
          <strong>${escapeHtml(p.name)}</strong>
          <span class="astral-tag">${p.recommended} recomend.</span>
          <span class="astral-tag astral-tag-ghost">${p.strategy}</span>
        </summary>
        <div class="astral-guide-provider-body">
          <div class="astral-guide-row"><span class="astral-guide-row-label">Cadastro</span><span>${escapeHtml(p.create)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Estratégia</span><span>${p.strategy === "round-robin" ? "Round-robin — alterna entre as contas" : "Fallback — usa a próxima quando a anterior quebra"}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Rota</span><span>${escapeHtml(p.routing)}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Contas</span><span>${p.recommended} recomendadas · máximo ${p.max}</span></div>
          <div class="astral-guide-row"><span class="astral-guide-row-label">Quota</span><span>${escapeHtml(p.quota)}</span></div>
          <div class="astral-guide-tip">${escapeHtml(p.tip)}</div>
          <div class="astral-row" style="margin-top:8px">
            <button class="astral-btn" data-action="open-signup" data-url="${escapeHtml(p.signup)}">Abrir cadastro ${ICONS.external}</button>
          </div>
        </div>
      </details>
    `).join("");

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Perguntas frequentes</h3>
          <span class="astral-tag astral-tag-ghost">FAQ oficial</span>
        </div>
        <p class="astral-sub">
          Baseado no guia oficial atualizado do AstralHub (<code>docs/FULL-GUIDELINE.md</code>).
          Clique em cada pergunta pra abrir a resposta.
        </p>
        ${faqCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Visão geral</div>
        <div class="astral-hint">
          O <strong>AstralHub</strong> junta <strong>7 providers gratuitos</strong> de LLM num só
          endpoint OpenAI-compatível (<code>${ASTRAL_BASE}/v1</code>). Pra você usar bem:
          <ol class="astral-guide-ol">
            <li><strong>Instale e mantenha o AstralHub aberto</strong> (<code>127.0.0.1:4319</code>) — o plugin não substitui o app</li>
            <li>Crie <strong>contas</strong> em cada provider e adicione no AstralHub (o plugin não cria contas)</li>
            <li>Cada conta ganha uma <strong>rota</strong>: rota direta ou um dos 5 sandboxes <strong>WARP</strong> (IPs diferentes)</li>
            <li>Combina várias contas num <strong>combo</strong> — vira um "modelo virtual" com estratégia
              <em>round-robin</em> (distribui) ou <em>fallback</em> (usa a próxima quando a anterior quebra)</li>
          </ol>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Endpoints locais</h3>
          <span class="astral-tag astral-tag-ghost">127.0.0.1:4319</span>
        </div>
        <p class="astral-sub">
          O plugin já conecta o OpenCode na URL global. Se outro agente for usar o AstralHub, estas são as três formas de apontar:
        </p>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Global</span><span><code>${ASTRAL_BASE}/v1</code> — todos os providers, modelos listados uma vez</span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Provider</span><span><code>${ASTRAL_BASE}/&lt;provider&gt;/v1</code> — <code>opencode</code>, <code>tokenharbor</code>, <code>nvidia</code>, <code>sandbase</code>, <code>tokenrouter</code>, <code>numes</code>, <code>ccode</code></span></div>
        <div class="astral-guide-row"><span class="astral-guide-row-label">Combos</span><span><code>${ASTRAL_BASE}/combos/v1</code> — só nomes de combo</span></div>
        <div class="astral-row" style="margin-top:8px">
          <button class="astral-btn" data-action="open-signup" data-url="https://github.com/saimuelbr/astralhub/blob/main/docs/FULL-GUIDELINE.md">Ver guia oficial completo ${ICONS.external}</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Direto vs WARP — quando usar cada</div>
        <div class="astral-hint">
          Cada provider costuma identificar você pelo <strong>IP + token da conta</strong>. Se você tem 3 contas
          e todas saem pelo seu IP real, o provider pode ligar uma à outra e cortar todas de uma vez.
          Os <strong>WARP sandboxes</strong> (WARP 1-5) do AstralHub dão IPs diferentes pra cada conta.
        </div>
        <ul class="astral-guide-ul">
          <li><strong>Rota direta</strong>: use pra <strong>1 conta por provider</strong>, a principal. Zero latência extra.</li>
          <li><strong>WARP 1 a 5</strong>: contas adicionais do mesmo provider — cada uma em um WARP diferente.
            Nunca ponha 2 contas do mesmo provider no mesmo WARP.</li>
          <li><strong>Máximo de 5 conexões WARP simultâneas</strong> — cada uma é um sandbox isolado com IP próprio e não afeta o seu sistema.</li>
          <li><strong>Sem app da Cloudflare</strong>: o WARP é nativo do AstralHub. Não deixe o Cloudflare One Client aberto — ele ocupa a porta que o WARP do AstralHub usa e impede a conexão.</li>
          <li><strong>Rotacionar WARP</strong>: no AstralHub, botão "Rotate WARP" troca o IP das sandboxes.
            Vale rodar 1x por dia ou quando sentir que bateu rate-limit cedo.</li>
        </ul>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Providers suportados</div>
        <div class="astral-hint" style="margin-bottom: 10px">Clique em cada um pra expandir cadastro, estratégia, rotas, limite de contas e quota.</div>
        ${providerCards}
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Combos — round-robin vs fallback</h3>
          <span class="astral-tag">recomendado: round-robin</span>
        </div>
        <p class="astral-sub">
          Um <strong>combo</strong> é um modelo virtual que o AstralHub expõe no <code>/v1/models</code>
          combinando várias contas. Você escolhe esse combo no OpenCode em vez de um modelo cru.
        </p>
        <div class="astral-grid-2">
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Round-robin</h3>
            </div>
            <p class="astral-sub">Distribui requests entre as contas, uma por vez.</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: multiplicar a quota efetiva (3 contas × 1000 reqs = 3000 reqs)</li>
              <li><strong>Use em</strong>: TokenHarbor, NVIDIA, TokenRouter</li>
              <li><strong>Trade-off</strong>: se 1 conta quebrar, 1/3 dos requests falham</li>
            </ul>
          </div>
          <div class="astral-stat-card">
            <div class="astral-card-head">
              <h3>Fallback</h3>
            </div>
            <p class="astral-sub">Usa a conta 1 até quebrar, aí vai pra 2, depois 3…</p>
            <ul class="astral-guide-ul">
              <li><strong>Pra quê</strong>: queimar a conta 1 antes de tocar nas reservas</li>
              <li><strong>Use em</strong>: OpenCode, SandBase, Numes, CCode</li>
              <li><strong>Trade-off</strong>: a conta 1 queima rápido</li>
            </ul>
          </div>
        </div>
        <p class="astral-sub" style="margin-top:12px">
          <strong>Receita boa pra quem tá começando</strong>: 1 combo "mix-free" em round-robin
          juntando TokenHarbor + NVIDIA + TokenRouter (os 3 generosos). Pra pico, 1 combo "burst"
          em fallback com OpenCode + SandBase. CCode e Numes só se precisar.
        </p>
        <p class="astral-sub" style="margin-top:8px">
          Configurando <strong>todos os provedores</strong> como no guia e usando Combos, a média de uso fica em <strong>8–12 horas</strong> — não existe uso infinito.
        </p>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Passo-a-passo recomendado</div>
        <ol class="astral-guide-ol">
          <li>Instale e abra o AstralHub (<code>127.0.0.1:4319</code>) — o ponto do botão flutuante fica verde. Ele precisa ficar aberto junto com o Kore</li>
          <li>Crie <strong>1 conta de cada</strong> provider pra começar; não precisa das 7 de uma vez (método de cadastro em cada cartão acima)</li>
          <li>Adicione as contas no AstralHub e atribua a rota de cada uma: a primeira em "direto", as próximas em WARP 1, 2…</li>
          <li>Clique em "Test" em cada conta — se der verde, tá ativa</li>
          <li>Crie 1 combo em round-robin pros providers generosos (TokenHarbor + NVIDIA + TokenRouter)</li>
          <li>Volte na aba <strong>Instalar</strong> do plugin → baixe e rode o <strong>auto-sync</strong> (ou o <code>install.bat</code>) pra atualizar o <code>opencode.json</code></li>
          <li>Abra conversa nova no OpenCode → selecione um modelo do grupo <strong>AstralHub (Kore)</strong></li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Regras de ouro (guia oficial)</div>
        <ol class="astral-guide-ol">
          <li><strong>Respeite o máximo de contas de cada provider</strong> — passar do limite é a causa número 1 de flag, restrição e ban.</li>
          <li><strong>Espalhe as contas em rotas diferentes</strong> como o mapa de cada provider manda. Não rode todas pelo mesmo IP.</li>
          <li><strong>Quando todas as contas de um provider baterem o limite, pare</strong> — não adicione mais contas pra caçar cota.</li>
          <li><strong>No máximo 5 conexões WARP simultâneas.</strong></li>
          <li><strong>Crie as contas no site do provider primeiro</strong>, depois adicione no AstralHub com a estratégia e a rota recomendadas.</li>
          <li><strong>Prefira Combos</strong> a adicionar mais contas a um único provider.</li>
        </ol>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Problemas comuns</div>
        <ul class="astral-guide-ul">
          <li><strong>"AstralHub não detectado"</strong>: confira se o executável tá rodando e que a porta 4319 tá livre (não tem outro app usando).</li>
          <li><strong>WARP não conecta</strong>: feche o aplicativo da Cloudflare (One Client) — ele ocupa a porta que o WARP nativo do AstralHub usa.</li>
          <li><strong>Modelos no OpenCode somem</strong>: você reinstalou o plugin ou o <code>opencode.json</code> foi sobrescrito. Clique em Instalar de novo — é idempotente.</li>
          <li><strong>Erro 429 (rate limit)</strong>: a conta ativa queimou. Se for combo round-robin, o AstralHub pula sozinho pra próxima. Em fallback, idem. Se for conta única, rotacione o WARP ou troque de conta.</li>
          <li><strong>Erro 401 (unauthorized)</strong>: a API key da conta é inválida ou expirou. Recrie no painel do provider e atualize no AstralHub.</li>
          <li><strong>Resposta muito lenta</strong>: o WARP tem overhead; se a conta direta não tem problema de rate-limit, use ela em rota direta pra latência menor.</li>
        </ul>
      </div>
    `;
  }

  function bindGuideActions() {
    bodyEl.querySelectorAll('[data-action="open-signup"]').forEach((btn) => {
      btn.onclick = () => openExternal(btn.dataset.url);
    });
  }

  function providerColor(id) {
    const map = {
      opencode: "#8459ec",
      tokenharbor: "#4ade80",
      nvidia: "#76b900",
      sandbase: "#fbbf24",
      tokenrouter: "#38bdf8",
      numes: "#f472b6",
      ccode: "#ff8c6b",
    };
    return map[id] || "#888";
  }

  const INSTALLER_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/install.bat";
  const WATCHER_INSTALLER_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/install-watcher.bat";
  const WATCHER_PS1_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/astral-watcher.ps1";
  const WATCHER_UNINSTALL_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/raw/main/uninstall-watcher.bat";
  const INSTALLER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/install.ps1";
  const WATCHER_SOURCE_URL = "https://github.com/iTristaoo/kore-astralhub-wizard/blob/main/astral-watcher.ps1";

  // ---- Instalar (aba principal) ----
  function renderInstall() {
    if (!state.online) return renderOffline();
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Antes de instalar</h3>
          <span class="astral-tag astral-tag-ghost">leia primeiro</span>
        </div>
        <p class="astral-sub">
          O plugin só conecta o AstralHub ao OpenCode — <strong>ele não traz cota pronta</strong>.
          Para os modelos aparecerem no seletor do Kore/OpenCode, você precisa:
        </p>
        <ol class="astral-guide-ol">
          <li><strong>Criar as contas nos provedores</strong> (OpenCode, TokenHarbor, NVIDIA, SandBase, TokenRouter, Numes, CCode) — o método de cadastro de cada um está na aba <strong>Guia</strong>.</li>
          <li><strong>Adicionar cada conta no AstralHub</strong> e atribuir a estratégia (round-robin/fallback) e a rota de requisição (Direta ou WARP 1–5).</li>
          <li><strong>Manter o AstralHub aberto</strong> em <code>127.0.0.1:4319</code> sempre que for usar — sem ele o plugin fica offline e as requisições falham.</li>
        </ol>
        <div class="astral-row">
          <button class="astral-btn" data-action="go-guide">Abrir o Guia de contas e rotas</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Auto-sync</h3>
          <span class="astral-tag">recomendado</span>
        </div>
        <p class="astral-sub">
          Um processo fica em background verificando o AstralHub a cada 20 segundos.
          Quando detecta mudança, grava os ${state.models.length} modelos no
          <code>opencode.json</code> preservando o resto. Conectou conta nova? Em 20 segundos
          tá lá. Instala uma vez, acabou.
        </p>
        <div class="astral-row">
          <button class="astral-btn primary" data-action="download-watcher">Baixar auto-sync</button>
          <button class="astral-btn" data-action="download-watcher-uninstall">Desinstalar</button>
          <a href="#" data-action="view-watcher-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
        <div id="astral-install-feedback" class="astral-sub" style="margin-top:4px"></div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Instalador de uma vez</h3>
        </div>
        <p class="astral-sub">
          Alternativa manual — você roda o <code>install.bat</code> cada vez que quiser atualizar.
          Mesma lógica, sem o watcher em background.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="download-installer">Baixar install.bat</button>
          <a href="#" data-action="view-source" class="astral-link-right">ver código fonte ${ICONS.external}</a>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Contas & WARP</h3>
        </div>
        <p class="astral-sub">
          Criar contas, rotacionar WARP e configurar combos é feito dentro do próprio AstralHub.
          Veja a aba <strong>Guia</strong> aqui pra receita completa dos 7 providers.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="open-astralhub">Abrir AstralHub no GitHub ${ICONS.external}</button>
          <button class="astral-btn" data-action="refresh">Atualizar status</button>
        </div>
      </div>
    `;
  }

  function bindInstallActions() {
    const fb = bodyEl.querySelector("#astral-install-feedback");

    const goGuide = bodyEl.querySelector('[data-action="go-guide"]');
    if (goGuide) goGuide.onclick = () => { activeTab = "guide"; render(); };

    // Pra o watcher precisa baixar 2 arquivos (install-watcher.bat + astral-watcher.ps1 ficam na mesma pasta).
    // O install-watcher.bat procura astral-watcher.ps1 do lado dele (%~dp0), então a ordem importa.
    const dlWatcher = bodyEl.querySelector('[data-action="download-watcher"]');
    if (dlWatcher) dlWatcher.onclick = async () => {
      dlWatcher.disabled = true;
      const old = dlWatcher.textContent;
      dlWatcher.textContent = "Baixando…";
      try {
        // Baixa o .ps1 primeiro (fica na pasta Downloads), depois o .bat.
        await openExternal(WATCHER_PS1_URL);
        await new Promise(r => setTimeout(r, 400));
        await openExternal(WATCHER_INSTALLER_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">2 arquivos baixados.</span> Abra a pasta Downloads, confirme que <code>astral-watcher.ps1</code> e <code>install-watcher.bat</code> estão juntos, e dê duplo-clique no <code>install-watcher.bat</code>.`;
        toast("2 arquivos baixados — rode o install-watcher.bat", 6000);
        dlWatcher.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dlWatcher.textContent = old; dlWatcher.disabled = false; }, 3000);
      }
    };

    const dlUninstall = bodyEl.querySelector('[data-action="download-watcher-uninstall"]');
    if (dlUninstall) dlUninstall.onclick = async () => {
      dlUninstall.disabled = true;
      const old = dlUninstall.textContent;
      dlUninstall.textContent = "Baixando…";
      try {
        await openExternal(WATCHER_UNINSTALL_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">Download iniciado.</span> Abra Downloads e dê duplo-clique no <code>uninstall-watcher.bat</code>.`;
        toast("uninstall-watcher.bat baixando", 4000);
        dlUninstall.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dlUninstall.textContent = old; dlUninstall.disabled = false; }, 3000);
      }
    };

    const dl = bodyEl.querySelector('[data-action="download-installer"]');
    if (dl) dl.onclick = async () => {
      dl.disabled = true;
      const old = dl.textContent;
      dl.textContent = "Baixando…";
      // Primeiro tenta o caminho auto (opencode:// se tiver — raramente funciona em release,
      // mas é silencioso quando falha).
      const auto = await tryAutoInstall();
      if (auto) {
        if (fb) fb.innerHTML = `<span class="astral-good">Instalado automático em <code>${escapeHtml(auto.path)}</code> com ${auto.modelsCount} modelos.</span> Abra conversa nova no OpenCode.`;
        toast(`AstralHub integrado · ${auto.modelsCount} modelos`, 5000);
        dl.textContent = "Instalado";
        await refreshState();
        updateFabStatus();
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 2500);
        return;
      }
      try {
        await openExternal(INSTALLER_URL);
        if (fb) fb.innerHTML = `<span class="astral-good">Download iniciado.</span> Abra Downloads e dê duplo-clique no <code>install.bat</code>.`;
        toast("install.bat baixando", 4000);
        dl.textContent = "Baixado";
      } catch (e) {
        if (fb) fb.innerHTML = `<span class="astral-bad">${escapeHtml(e.message || "Erro no download.")}</span>`;
      } finally {
        setTimeout(() => { dl.textContent = old; dl.disabled = false; }, 3000);
      }
    };

    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };

    const open = bodyEl.querySelector('[data-action="open-astralhub"]');
    if (open) open.onclick = () => openExternal("https://github.com/saimuelbr/astralhub");

    const viewSrc = bodyEl.querySelector('[data-action="view-source"]');
    if (viewSrc) viewSrc.onclick = (e) => { e.preventDefault(); openExternal(INSTALLER_SOURCE_URL); };

    const viewWatcherSrc = bodyEl.querySelector('[data-action="view-watcher-source"]');
    if (viewWatcherSrc) viewWatcherSrc.onclick = (e) => { e.preventDefault(); openExternal(WATCHER_SOURCE_URL); };
  }

  // ---- Modelos ----
  function renderModels() {
    if (!state.models.length) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Nenhum modelo disponível</div>
          <div class="astral-hint">
            O AstralHub respondeu <code>/v1/models</code> vazio. Adicione contas na UI/CLI
            do AstralHub pra ver modelos aqui.
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn" data-action="refresh-models">Recarregar</button>
          </div>
        </div>
      `;
    }
    const grouped = modelsByProvider();
    // Deduplica por name (AstralHub expoe cada modelo 2x: id curto + id com prefixo)
    const dedupeGroup = (items) => {
      const seen = new Map();
      for (const m of items.sort((a, b) => (a.id || "").length - (b.id || "").length)) {
        const key = m.name || m.id;
        if (!seen.has(key)) seen.set(key, m);
      }
      return Array.from(seen.values());
    };
    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>Catálogo do AstralHub</h3>
          <span class="astral-tag">${state.models.length} modelos · ${grouped.length} providers</span>
        </div>
        <p class="astral-sub">
          Lista ao vivo de <code>/v1/models</code> no <code>${ASTRAL_BASE}</code>.
          Instale o auto-sync pra o OpenCode acompanhar automaticamente.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh-models">Recarregar</button>
        </div>
      </div>
      ${grouped.map(([owner, items]) => {
        const deduped = dedupeGroup(items);
        return `
        <div class="astral-card">
          <div class="astral-card-head">
            <h3>${escapeHtml(PROVIDER_LABEL[owner] || owner)}</h3>
            <span class="astral-tag astral-tag-ghost">${deduped.length}${deduped.length !== items.length ? ` <span class="astral-sub">(${items.length} com alias)</span>` : ""}</span>
          </div>
          <div class="astral-model-list">
            ${deduped.map(m => `
              <div class="astral-model">
                <div class="astral-model-name">${escapeHtml(m.name || m.id)}</div>
                <div class="astral-model-meta">
                  <code class="astral-mono">${escapeHtml(m.id)}</code>${m.context_window ? ` · ctx ${formatNum(m.context_window)}` : ""}${m.max_output_tokens ? ` · out ${formatNum(m.max_output_tokens)}` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;}).join("")}
    `;
  }

  function bindModelsActions() {
    const r = bodyEl.querySelector('[data-action="refresh-models"]');
    if (r) r.onclick = async () => { r.disabled = true; r.textContent = "…"; await refreshState(); render(); };
  }

  // ---- Status ----
  function renderStatus() {
    const h = state.health || {};
    const warp = h.warp && Array.isArray(h.warp.instances) ? h.warp.instances : [];
    const bridgeUp = !!(h.bridge && h.bridge.up);
    const accTotal = (h.accounts && h.accounts.total) || 0;
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers : [];
    const uptime = typeof h.uptimeMs === "number" ? Math.round(h.uptimeMs / 1000) : null;
    const warpUp = warp.filter(w => w && w.enabled).length;

    return `
      <div class="astral-card">
        <div class="astral-card-head">
          <h3>AstralHub</h3>
          ${h.version ? `<span class="astral-tag">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-grid-3">
          ${statTile("Conexão", "Online", "good")}
          ${statTile("Bridge TLS", bridgeUp ? "Up" : "Down", bridgeUp ? "good" : "warn")}
          ${statTile("Uptime", uptime != null ? formatUptime(uptime) : "—")}
        </div>
        <div class="astral-grid-3">
          ${statTile("Modelos", String(state.models.length))}
          ${statTile("Contas", `${accEnabled}<span class="astral-sub"> / ${accTotal}</span>`)}
          ${statTile("Providers", String(providers.length))}
        </div>
        <div class="astral-grid-3">
          ${statTile("WARP ativos", `${warpUp}<span class="astral-sub"> / ${warp.length}</span>`)}
          ${statTile("Endpoint", `<code class="astral-mono">${ASTRAL_BASE}</code>`)}
          ${statTile("Config", h.configPath ? `<code class="astral-mono">${escapeHtml(String(h.configPath).split(/[\\/]/).pop() || "")}</code>` : "—")}
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-head">
          <h3>OpenCode</h3>
          <span class="astral-tag astral-tag-ghost">via watcher</span>
        </div>
        <p class="astral-sub">
          A UI nativa do OpenCode no release do Kore não expõe a API de config pro plugin,
          então não dá pra ler o <code>opencode.json</code> daqui pra confirmar o estado do provider.
          Se você rodou o <code>install.bat</code> ou instalou o auto-sync, o bloco <code>astralhub</code>
          tá lá — só ver abrindo uma conversa nova no OpenCode.
        </p>
        <div class="astral-row">
          <button class="astral-btn" data-action="refresh">Atualizar</button>
        </div>
      </div>
    `;
  }

  // Mini status card fixo na sidebar — sempre visível em qualquer aba.
  function renderSideStatus() {
    const el = backdropEl && backdropEl.querySelector("#astral-side-status");
    if (!el) return;
    const h = state.health || {};
    const accEnabled = (h.accounts && h.accounts.enabled) || 0;
    const providers = Array.isArray(h.providers) ? h.providers.length : 0;

    if (!state.online) {
      el.innerHTML = `
        <div class="astral-side-card astral-side-card-offline">
          <div class="astral-side-card-head">
            <span class="astral-side-dot"></span>
            <span class="astral-side-card-title">Offline</span>
          </div>
          <div class="astral-side-card-sub">
            AstralHub não respondeu em <code class="astral-mono">:4319</code>
          </div>
          <button class="astral-btn astral-side-btn-full" data-action="side-retry" type="button">
            Tentar de novo
          </button>
        </div>
      `;
      const btn = el.querySelector('[data-action="side-retry"]');
      if (btn) btn.onclick = async () => { await refreshState(); updateFabStatus(); render(); };
      return;
    }

    el.innerHTML = `
      <div class="astral-side-card">
        <div class="astral-side-card-head">
          <span class="astral-side-dot astral-side-dot-ok"></span>
          <span class="astral-side-card-title">Online</span>
          ${h.version ? `<span class="astral-side-card-ver">v${escapeHtml(h.version)}</span>` : ""}
        </div>
        <div class="astral-side-metrics">
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Modelos</div>
            <div class="astral-side-metric-value">${state.models.length}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Contas</div>
            <div class="astral-side-metric-value">${accEnabled}</div>
          </div>
          <div class="astral-side-metric">
            <div class="astral-side-metric-label">Providers</div>
            <div class="astral-side-metric-value">${providers}</div>
          </div>
        </div>
      </div>
      <button class="astral-btn primary astral-side-btn-full" data-action="side-install" type="button">
        Baixar auto-sync
      </button>
    `;
    const inst = el.querySelector('[data-action="side-install"]');
    if (inst) inst.onclick = async () => { activeTab = "install"; render(); };
  }

  function statTile(label, valueHtml, state) {
    const cls = state ? ` astral-stat-${state}` : "";
    return `
      <div class="astral-stat-card">
        <div class="astral-stat-label">${escapeHtml(label)}</div>
        <div class="astral-stat${cls}">${valueHtml}</div>
      </div>
    `;
  }

  function bindStatusActions() {
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      await refreshState();
      updateFabStatus();
      render();
    };
  }

  // ---- Offline ----
  function renderOffline() {
    return `
      <div class="astral-offline">
        <h3>AstralHub não detectado</h3>
        <p>
          O plugin precisa do AstralHub rodando em <code>127.0.0.1:4319</code>.
          Baixe o executável, abra, e clique em "Tentar de novo".
        </p>
        <div class="astral-row" style="justify-content:center">
          <button class="astral-btn astral-btn-primary" data-action="retry">Tentar de novo</button>
          <button class="astral-btn" data-action="download">Baixar AstralHub</button>
        </div>
      </div>
    `;
  }

  function bindOfflineActions() {
    const retry = bodyEl.querySelector('[data-action="retry"]');
    if (retry) retry.onclick = async () => {
      retry.disabled = true; retry.textContent = "Verificando…";
      await refreshState(); updateFabStatus(); render();
    };
    const dl = bodyEl.querySelector('[data-action="download"]');
    if (dl) dl.onclick = () => openExternal("https://github.com/saimuelbr/astralhub/releases");
  }

  // ========================================================================
  // helpers
  // ========================================================================

  function modelsByProvider() {
    const buckets = new Map();
    for (const m of state.models) {
      const key = (m.owned_by || m.provider || "outros").toLowerCase();
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(m);
    }
    return Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatNum(n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
    return String(n);
  }

  function formatUptime(secs) {
    if (secs < 60) return secs + "s";
    if (secs < 3600) return Math.floor(secs / 60) + "m";
    if (secs < 86400) return Math.floor(secs / 3600) + "h " + Math.floor((secs % 3600) / 60) + "m";
    return Math.floor(secs / 86400) + "d";
  }

  // ========================================================================
  // boot
  // ========================================================================

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(() => {
      updateFabStatus();
      if (bodyEl) render();
    }), POLL_INTERVAL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
