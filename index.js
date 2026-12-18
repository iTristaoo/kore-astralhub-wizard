// AstralHub Wizard · plugin Kore pra conectar + facilitar criação de contas no AstralHub.
// Fala com o AstralHub em http://127.0.0.1:4319 (Admin API).
// Usa o fetch mediado do Kore (permissão ui.network).

(() => {
  "use strict";

  const PLUGIN_ID = "kore-astralhub-wizard";
  const ASTRAL_BASE = "http://127.0.0.1:4319";
  const POLL_INTERVAL = 15000; // 15s entre pings de saúde

  // -------- Providers (a verdade está em docs/FULL-GUIDELINE.md do AstralHub) --------
  const PROVIDERS = [
    { id: "opencode",     name: "OpenCode",     signup: "https://opencode.ai/signup",            recommended: 4, max: 6, strategy: "fallback",   note: "cota diária individual · WARP 1-5 + direto" },
    { id: "tokenharbor",  name: "TokenHarbor",  signup: "https://tokenharbor.ai/register",       recommended: 5, max: 7, strategy: "round-robin",note: "cota semanal grande · 3 direto + 4 WARP" },
    { id: "nvidia",       name: "NVIDIA NIM",   signup: "https://build.nvidia.com/explore/discover", recommended: 2, max: 3, strategy: "round-robin", note: "40 req/min por key · direto + WARP 1-2" },
    { id: "sandbase",     name: "SandBase",     signup: "https://sandbase.ai/signup",            recommended: 2, max: 4, strategy: "fallback",   note: "cota diária generosa · WARP 1-3 + direto" },
    { id: "tokenrouter",  name: "TokenRouter",  signup: "https://tokenrouter.ai/register",       recommended: 2, max: 3, strategy: "round-robin",note: "quota diária muito generosa · direto + WARP 1-2" },
    { id: "numes",        name: "Numes.ai",     signup: "https://numes.ai/signup",               recommended: 1, max: 2, strategy: "fallback",   note: "provedor instável · direto + WARP 1" },
    { id: "ccode",        name: "CCode",        signup: "https://ccode.ai/register",             recommended: 2, max: 4, strategy: "fallback",   note: "$10/mês · WARP 1-3 + direto" },
  ];

  // -------- estado global do plugin --------
  const state = {
    online: false,
    accounts: [],
    warp: null,
    models: 0,
    wizardProvider: null, // id do provider ativo no wizard
    pollTimer: null,
  };

  let fabEl = null;
  let backdropEl = null;
  let bodyEl = null;
  let activeTab = "status";

  const kore = window.Kore || {};
  const toast = (msg, ms) => (kore.toast ? kore.toast(msg, ms || 3500) : console.log("[astral]", msg));

  // Abre URL externa pelo daemon do Kore (webbrowser.open no SO; Electron bloqueia window.open).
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
      // Fallback: tenta window.open mesmo (algumas janelas do Kore permitem) e pede pro usuário copiar.
      try { window.open(url, "_blank", "noopener,noreferrer"); } catch {}
      toast("Não consegui abrir. Copie: " + url.slice(0, 60) + "…", 6000);
    }
  }

  // ========================================================================
  // AstralHub Admin API client (usa fetch mediado do Kore)
  // ========================================================================

  async function astral(path, { method = "GET", body = null, timeout = 8000 } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const init = { method, signal: ctrl.signal, headers: { "Content-Type": "application/json" } };
      if (body != null) init.body = JSON.stringify(body);
      const res = await fetch(ASTRAL_BASE + path, init);
      clearTimeout(t);
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      if (!res.ok) {
        const err = new Error((data && data.error) || `HTTP ${res.status}`);
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(t);
    }
  }

  async function detectAstralHub() {
    try {
      await astral("/live", { timeout: 3000 });
      state.online = true;
    } catch {
      state.online = false;
    }
    return state.online;
  }

  async function refreshState() {
    await detectAstralHub();
    if (!state.online) {
      state.accounts = [];
      state.warp = null;
      state.models = 0;
      return;
    }
    try {
      const acc = await astral("/api/accounts");
      state.accounts = Array.isArray(acc && acc.accounts) ? acc.accounts : (Array.isArray(acc) ? acc : []);
    } catch { state.accounts = []; }
    try {
      state.warp = await astral("/api/warp");
    } catch { state.warp = null; }
    try {
      const m = await astral("/v1/models");
      state.models = Array.isArray(m && m.data) ? m.data.length : 0;
    } catch { state.models = 0; }
  }

  async function rotateAllWarp() {
    return astral("/api/warp/rotate-all", { method: "POST", timeout: 20000 });
  }

  async function testAccount(id) {
    return astral(`/api/accounts/${encodeURIComponent(id)}/test`, { method: "POST", timeout: 15000 });
  }

  async function createAccount(payload) {
    return astral("/api/accounts", { method: "POST", body: payload });
  }

  function accountsForProvider(providerId) {
    return state.accounts.filter((a) => a && a.provider === providerId);
  }

  // ========================================================================
  // UI · botão flutuante (FAB)
  // ========================================================================

  function mountFab() {
    if (fabEl) return;
    fabEl = document.createElement("button");
    fabEl.id = "astral-fab";
    fabEl.type = "button";
    fabEl.innerHTML = '<span class="astral-dot"></span><span>AstralHub</span>';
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
  }

  // ========================================================================
  // UI · modal + abas
  // ========================================================================

  function openModal() {
    if (backdropEl) return;
    backdropEl = document.createElement("div");
    backdropEl.id = "astral-backdrop";
    backdropEl.onclick = (e) => { if (e.target === backdropEl) closeModal(); };

    const modal = document.createElement("div");
    modal.id = "astral-modal";
    modal.innerHTML = `
      <div class="astral-header">
        <div class="astral-title">
          AstralHub Wizard
          <span class="astral-badge">BETA</span>
        </div>
        <button class="astral-close" type="button" aria-label="Fechar">×</button>
      </div>
      <div class="astral-tabs">
        <button class="astral-tab" data-tab="status">Status</button>
        <button class="astral-tab" data-tab="wizard">Signup Wizard</button>
        <button class="astral-tab" data-tab="config">Configuração</button>
      </div>
      <div class="astral-body" id="astral-body"></div>
    `;
    backdropEl.appendChild(modal);
    document.body.appendChild(backdropEl);
    bodyEl = modal.querySelector("#astral-body");
    modal.querySelector(".astral-close").onclick = closeModal;
    for (const btn of modal.querySelectorAll(".astral-tab")) {
      btn.onclick = () => { activeTab = btn.dataset.tab; render(); };
    }
    document.addEventListener("keydown", onEscape);
    refreshState().then(() => { updateFabStatus(); render(); });
    render();
  }

  function closeModal() {
    if (backdropEl) { backdropEl.remove(); backdropEl = null; bodyEl = null; }
    document.removeEventListener("keydown", onEscape);
  }

  function onEscape(e) { if (e.key === "Escape") closeModal(); }

  function render() {
    if (!bodyEl) return;
    // sync tabs
    const tabs = backdropEl.querySelectorAll(".astral-tab");
    for (const t of tabs) t.dataset.active = String(t.dataset.tab === activeTab);
    if (!state.online && activeTab !== "status") {
      bodyEl.innerHTML = renderOffline();
      bindOfflineActions();
      return;
    }
    if (activeTab === "status")  { bodyEl.innerHTML = renderStatus();  bindStatusActions();  return; }
    if (activeTab === "wizard")  { bodyEl.innerHTML = renderWizard();  bindWizardActions();  return; }
    if (activeTab === "config")  { bodyEl.innerHTML = renderConfig();  bindConfigActions();  return; }
  }

  // ---- Status tab ----
  function renderStatus() {
    if (!state.online) return renderOffline();
    const warpUp = state.warp && Array.isArray(state.warp.instances)
      ? state.warp.instances.filter((w) => (w && (w.status === "up" || w.connected))).length
      : 0;
    const warpTotal = state.warp && Array.isArray(state.warp.instances) ? state.warp.instances.length : 0;
    const configured = PROVIDERS.filter((p) => accountsForProvider(p.id).length > 0).length;
    return `
      <div class="astral-card">
        <div class="astral-card-title">Estado atual</div>
        <div class="astral-status-grid">
          <div class="astral-stat">
            <div class="astral-stat-label">Conexão</div>
            <div class="astral-stat-value astral-good">Online</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Contas</div>
            <div class="astral-stat-value">${state.accounts.length}</div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Providers configurados</div>
            <div class="astral-stat-value">${configured}<span style="font-size:14px;opacity:.5"> / 7</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Sandboxes WARP</div>
            <div class="astral-stat-value">${warpUp}<span style="font-size:14px;opacity:.5"> / ${warpTotal}</span></div>
          </div>
          <div class="astral-stat">
            <div class="astral-stat-label">Modelos no catálogo</div>
            <div class="astral-stat-value">${state.models}</div>
          </div>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Providers</div>
        <div class="astral-provider-list">
          ${PROVIDERS.map((p) => {
            const n = accountsForProvider(p.id).length;
            const ok = n > 0;
            return `
              <div class="astral-provider">
                <div class="astral-provider-icon">${p.name.slice(0, 2).toUpperCase()}</div>
                <div>
                  <div class="astral-provider-name">${p.name} ${ok ? "✓" : ""}</div>
                  <div class="astral-provider-meta">${p.note}</div>
                </div>
                <div class="astral-provider-count">${n} / ${p.recommended} rec.</div>
                <button class="astral-btn" data-action="goto-wizard" data-provider="${p.id}">
                  ${ok ? "Adicionar" : "Configurar"}
                </button>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <div class="astral-row">
        <button class="astral-btn" data-action="refresh">Atualizar</button>
        <button class="astral-btn" data-action="rotate-all">Rotacionar todas as WARPs</button>
      </div>
    `;
  }

  function bindStatusActions() {
    bodyEl.querySelectorAll('[data-action="goto-wizard"]').forEach((btn) => {
      btn.onclick = () => { state.wizardProvider = btn.dataset.provider; activeTab = "wizard"; render(); };
    });
    const refresh = bodyEl.querySelector('[data-action="refresh"]');
    if (refresh) refresh.onclick = async () => { refresh.disabled = true; await refreshState(); updateFabStatus(); render(); };
    const rot = bodyEl.querySelector('[data-action="rotate-all"]');
    if (rot) rot.onclick = async () => {
      rot.disabled = true; rot.textContent = "Rotacionando…";
      try { await rotateAllWarp(); toast("WARPs rotacionadas — novos IPs em andamento."); }
      catch (e) { toast("Erro: " + e.message); }
      finally { rot.disabled = false; rot.textContent = "Rotacionar todas as WARPs"; await refreshState(); render(); }
    };
  }

  // ---- Wizard tab ----
  function renderWizard() {
    if (!state.wizardProvider) {
      return `
        <div class="astral-card">
          <div class="astral-card-title">Escolha um provider</div>
          <div class="astral-hint">
            O wizard vai: (1) rotacionar as sandboxes WARP do AstralHub pra garantir IP novo,
            (2) abrir a página de signup do provider em nova aba, (3) esperar você copiar a key,
            (4) validar a key e inserir no AstralHub. Repita pra adicionar mais contas.
          </div>
          <div class="astral-provider-list" style="margin-top:12px">
            ${PROVIDERS.map((p) => {
              const n = accountsForProvider(p.id).length;
              return `
                <div class="astral-provider">
                  <div class="astral-provider-icon">${p.name.slice(0, 2).toUpperCase()}</div>
                  <div>
                    <div class="astral-provider-name">${p.name}</div>
                    <div class="astral-provider-meta">${p.note}</div>
                  </div>
                  <div class="astral-provider-count">${n} / ${p.recommended} rec.</div>
                  <button class="astral-btn astral-btn-primary" data-action="pick" data-provider="${p.id}">Começar</button>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      `;
    }
    const p = PROVIDERS.find((x) => x.id === state.wizardProvider);
    const existing = accountsForProvider(p.id);
    return `
      <div class="astral-card">
        <div class="astral-card-title">Signup · ${p.name}</div>
        <div class="astral-hint">${p.note}</div>
        <div class="astral-hint">Já configurado: ${existing.length} / ${p.max} (máx). Recomendado: ${p.recommended}.</div>

        <div class="astral-row" style="margin-top:14px">
          <button class="astral-btn" data-action="rotate">1. Rotacionar WARP</button>
          <button class="astral-btn" data-action="open-signup">2. Abrir página de signup</button>
        </div>
        <div class="astral-hint">Faça o cadastro, confirme o email, abra o painel do provider e copie a API key.</div>

        <div style="margin-top:14px">
          <div class="astral-card-title">3. Cole a API key aqui</div>
          <input class="astral-input" id="astral-key" type="text" placeholder="sk-…" autocomplete="off" spellcheck="false" />
          <div class="astral-row" style="margin-top:8px">
            <input class="astral-input" id="astral-label" type="text" placeholder="Rótulo (ex.: ${p.name.toLowerCase()}-1)" style="flex:1" />
            <select class="astral-input" id="astral-route" style="width:auto">
              <option value="direct">Rota: direto</option>
              <option value="warp-1">Rota: WARP 1</option>
              <option value="warp-2">Rota: WARP 2</option>
              <option value="warp-3">Rota: WARP 3</option>
              <option value="warp-4">Rota: WARP 4</option>
              <option value="warp-5">Rota: WARP 5</option>
            </select>
          </div>
          <div class="astral-row" style="margin-top:10px">
            <button class="astral-btn astral-btn-primary" data-action="save">Validar & salvar</button>
            <button class="astral-btn" data-action="back">← Voltar</button>
          </div>
          <div id="astral-feedback" class="astral-hint"></div>
        </div>
      </div>
    `;
  }

  function bindWizardActions() {
    bodyEl.querySelectorAll('[data-action="pick"]').forEach((btn) => {
      btn.onclick = () => { state.wizardProvider = btn.dataset.provider; render(); };
    });
    const back = bodyEl.querySelector('[data-action="back"]');
    if (back) back.onclick = () => { state.wizardProvider = null; render(); };

    const rot = bodyEl.querySelector('[data-action="rotate"]');
    if (rot) rot.onclick = async () => {
      rot.disabled = true; rot.textContent = "Rotacionando…";
      try { await rotateAllWarp(); toast("IPs novos nas sandboxes WARP."); }
      catch (e) { toast("Erro: " + e.message); }
      finally { rot.disabled = false; rot.textContent = "1. Rotacionar WARP"; }
    };

    const openSignup = bodyEl.querySelector('[data-action="open-signup"]');
    if (openSignup) openSignup.onclick = () => {
      const p = PROVIDERS.find((x) => x.id === state.wizardProvider);
      if (p) openExternal(p.signup);
    };

    const save = bodyEl.querySelector('[data-action="save"]');
    if (save) save.onclick = async () => {
      const p = PROVIDERS.find((x) => x.id === state.wizardProvider);
      if (!p) return;
      const keyInput = bodyEl.querySelector("#astral-key");
      const labelInput = bodyEl.querySelector("#astral-label");
      const routeInput = bodyEl.querySelector("#astral-route");
      const feedback = bodyEl.querySelector("#astral-feedback");
      const apiKey = (keyInput.value || "").trim();
      const label = (labelInput.value || `${p.id}-${accountsForProvider(p.id).length + 1}`).trim();
      const route = routeInput.value;

      if (!apiKey) { feedback.textContent = "Cole a API key antes de salvar."; return; }
      save.disabled = true; save.textContent = "Validando…";
      try {
        // 1. tenta criar a conta
        const created = await createAccount({ provider: p.id, label, api_key: apiKey, route });
        // 2. roda o /test se o AstralHub devolver um id
        const newId = created && (created.id || (created.account && created.account.id));
        if (newId) {
          try {
            const result = await testAccount(newId);
            if (result && result.ok === false) {
              feedback.innerHTML = `⚠ Conta criada mas o teste falhou: ${escapeHtml(String(result.error || "key inválida"))}.`;
            } else {
              feedback.innerHTML = "✓ Conta criada e validada.";
              toast(`${p.name}: conta ${label} ativa!`, 4000);
            }
          } catch (e) {
            feedback.innerHTML = `✓ Conta criada. (Teste não pôde rodar: ${escapeHtml(e.message)})`;
          }
        } else {
          feedback.innerHTML = "✓ Conta criada.";
          toast(`${p.name}: conta ${label} criada.`, 4000);
        }
        keyInput.value = "";
        labelInput.value = "";
        await refreshState();
      } catch (e) {
        feedback.textContent = "Erro ao criar: " + e.message;
      } finally {
        save.disabled = false; save.textContent = "Validar & salvar";
      }
    };
  }

  // ---- Config tab ----
  function renderConfig() {
    const autoRotate = kore.apiBase ? (localStorage.getItem("autoRotateDaily") === "1") : false;
    return `
      <div class="astral-card">
        <div class="astral-card-title">Combos recomendados</div>
        <div class="astral-hint">
          Combos são modelos virtuais que agrupam vários providers com estratégia (fallback ou round-robin).
          O round-robin distribui requisições entre contas → estende a quota.
        </div>
        <div class="astral-row" style="margin-top:12px">
          <button class="astral-btn astral-btn-primary" data-action="create-default-combo">Criar combo padrão (round-robin)</button>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Rotação automática</div>
        <div class="astral-hint">
          Rotaciona as sandboxes WARP todos os dias à 00:00 (hora local do navegador). Útil pra começar o dia com IPs frescos.
        </div>
        <div class="astral-row" style="margin-top:10px">
          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="checkbox" id="astral-auto-rotate" ${autoRotate ? "checked" : ""} />
            <span>Ativar rotação diária</span>
          </label>
        </div>
      </div>

      <div class="astral-card">
        <div class="astral-card-title">Sobre</div>
        <div class="astral-hint">
          Este plugin fala com a Admin API do AstralHub em <code>${ASTRAL_BASE}</code>.
          Se o AstralHub não estiver rodando, abra-o separadamente (download em
          <a href="https://github.com/saimuelbr/astralhub/releases" target="_blank" rel="noopener">github.com/saimuelbr/astralhub</a>).
        </div>
      </div>
    `;
  }

  function bindConfigActions() {
    const combo = bodyEl.querySelector('[data-action="create-default-combo"]');
    if (combo) combo.onclick = async () => {
      combo.disabled = true; combo.textContent = "Criando…";
      try {
        const members = PROVIDERS
          .filter((p) => accountsForProvider(p.id).length > 0)
          .map((p) => ({ provider: p.id }));
        if (!members.length) { toast("Nenhum provider configurado ainda."); return; }
        await astral("/api/combos", { method: "POST", body: {
          name: "kore-default",
          strategy: "round-robin",
          members,
        }});
        toast(`Combo "kore-default" criado com ${members.length} providers.`, 4500);
      } catch (e) { toast("Erro: " + e.message); }
      finally { combo.disabled = false; combo.textContent = "Criar combo padrão (round-robin)"; }
    };

    const auto = bodyEl.querySelector("#astral-auto-rotate");
    if (auto) auto.onchange = () => {
      localStorage.setItem("autoRotateDaily", auto.checked ? "1" : "0");
      toast(auto.checked ? "Rotação diária ativada." : "Rotação diária desativada.");
    };
  }

  // ---- Offline tab ----
  function renderOffline() {
    return `
      <div class="astral-offline">
        <h3>AstralHub não detectado</h3>
        <p>
          Esse plugin precisa do AstralHub rodando em <code>127.0.0.1:4319</code>.
          Baixe, instale e inicie o AstralHub, depois clique em "Tentar de novo".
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
    if (retry) retry.onclick = async () => { retry.disabled = true; await refreshState(); updateFabStatus(); render(); };
    const dl = bodyEl.querySelector('[data-action="download"]');
    if (dl) dl.onclick = () => openExternal("https://github.com/saimuelbr/astralhub/releases");
  }

  // ========================================================================
  // helpers
  // ========================================================================

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ========================================================================
  // boot
  // ========================================================================

  function boot() {
    mountFab();
    refreshState().then(updateFabStatus);
    state.pollTimer = setInterval(() => refreshState().then(updateFabStatus), POLL_INTERVAL);

    // auto-rotate diário simples: checa a cada hora se trocamos de dia
    let lastDay = new Date().getDate();
    setInterval(() => {
      const d = new Date().getDate();
      if (d !== lastDay) {
        lastDay = d;
        if (localStorage.getItem("autoRotateDaily") === "1" && state.online) {
          rotateAllWarp().then(() => toast("WARPs rotacionadas (agenda diária)."))
            .catch((e) => console.warn("[astral] rotate-all falhou:", e.message));
        }
      }
    }, 60 * 60 * 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
