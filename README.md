# AstralHub Bridge

Plugin do Kore que **instala o AstralHub como provider do OpenCode** e mantém a lista de modelos sincronizada. Depois de configurado, todos os modelos do AstralHub (NVIDIA Nemotron, Kimi K3.1, DeepSeek V4.1, Minimax, Step 5, etc.) aparecem no seletor de modelos do OpenCode (**Build > …**) junto com os outros providers que você já tem.

O plugin também traz o **Guia em PT-BR** completo — contas, rotas de requisição, estratégias, combos e as perguntas frequentes do guia oficial do AstralHub (`docs/FULL-GUIDELINE.md`) — e a aba **Contas**, que gerencia as contas dos provedores direto pelo painel do Kore (adicionar, editar, testar, ativar/desativar, escolher rota e estratégia), através de um proxy loopback com allowlist: o do daemon do Kore quando o build tem a rota, ou o proxy local do plugin em `127.0.0.1:41991`.

## O que o plugin NÃO faz

- **Não fornece cota.** A cota vem das contas dos provedores configuradas **dentro do AstralHub**. Sem contas configuradas, `/v1/models` fica vazio e nada aparece no OpenCode.
- **Não cria contas** nos sites de OpenCode, TokenHarbor, NVIDIA, SandBase, TokenRouter, Numes ou CCode — a aba Contas cadastra no AstralHub a credencial que você já criou no site.
- **Não rotaciona WARP nem edita combos** — isso é feito na UI do AstralHub.
- **Não substitui o AstralHub.** O app precisa estar instalado e **em execução** em `127.0.0.1:4319`.

Motivo técnico: a API admin do AstralHub (`/api/*`) rejeita request cross-origin com `403 cross-origin admin request rejected` — só aceita Origin `http://localhost` ou `http://127.0.0.1`, e o renderer do plugin roda em outra origem. Por isso a aba Contas fala com um **proxy loopback com allowlist** (`/api/astral/*` → `127.0.0.1:4319/api/*`): o plugin tenta primeiro o proxy do daemon do Kore em `127.0.0.1:41990`; se o build em execução não tiver a rota, cai no **proxy local do plugin** (`astral-admin-proxy.ps1`, em `127.0.0.1:41991`), que roda no mesmo host, aplica a mesma allowlist estrita de rotas, valida Origin/Host loopback e nunca devolve o token admin ao renderer. Nenhuma das duas opções depende de `D:\Kore\source` nem de recompilar o `Kore.exe`. O que o AstralHub já expõe sem check de Origin continua sendo lido direto: `GET /live`, `GET /health`, `GET /v1/models` e `POST /v1/chat/completions`.

## O que acontece no clique

1. O plugin lê seu `opencode.json` via `opencode:///api/config` (protocolo interno do Kore, já autenticado)
2. Puxa todos os modelos do AstralHub via `GET http://127.0.0.1:4319/v1/models` e os combos via `GET http://127.0.0.1:4319/combos/v1/models`
3. Monta os blocos `astralhub` (modelos individuais, `baseURL` `/v1`) e `astralhub-combos` (combos, `baseURL` `/combos/v1`) com todos os modelos agrupados
4. Escreve o `opencode.json` modificado via `POST opencode:///api/experimental/fs/write`
5. Se o canal interno não estiver disponível no release (caso comum), cai no **auto-sync** ou no `install.bat`

## Auto-sync (recomendado)

Um processo em background verifica o AstralHub a cada 20 segundos e regrava o `opencode.json` quando os modelos ou combos mudam, preservando o resto do arquivo e a `apiKey` customizada. Conectou conta nova ou criou um combo? Em até 20 segundos está lá.

- `install-watcher.bat` é autocontido: extrai o `astral-watcher.ps1` e o `astral-admin-proxy.ps1` embutidos em base64, grava os dois em `%LOCALAPPDATA%\AstralHubWatcher`, cria dois atalhos no Startup (`AstralHubWatcher.lnk` e `AstralHubAdminProxy.lnk`) e inicia ambos escondidos
- `astral-watcher.ps1` é o loop (mutex de instância única, hash de `/v1/models` + `/combos/v1`, escrita atômica, log em `~/.config/opencode/astral-watcher.log`); grava também o provider **AstralHub Combos** em `astralhub-combos`
- `astral-admin-proxy.ps1` é o proxy local da aba Contas em `127.0.0.1:41991` (mutex de instância única, allowlist `/api/astral/*`, CORS/Origin/Host restritos a loopback e às origens do renderer, log em `%LOCALAPPDATA%\AstralHubWatcher\astral-admin-proxy.log`), iniciado no logon pelo atalho `AstralHubAdminProxy.lnk`
- `uninstall-watcher.bat` para o watcher e o proxy, remove os dois atalhos e apaga a pasta (o `opencode.json` fica como está)
- Os botões **Baixar auto-sync** e **Baixar install.bat** baixam os arquivos prontos via Blob/`<a download>` no próprio Electron (não abrem o código do GitHub no Chrome). `install-watcher.bat` e `install.bat` são autocontidos: extraem os `.ps1` embutidos em base64 e rodam sozinhos, sem precisar manter os arquivos na mesma pasta (os botões baixam `.ps1` + `.bat` juntos para consulta)

Alternativa manual: `install.bat` (autocontido) extrai e roda `install.ps1` uma vez, faz o mesmo merge (modelos + combos), extrai o `astral-admin-proxy.ps1` para `%LOCALAPPDATA%\AstralHubWatcher`, cria o atalho `AstralHubAdminProxy.lnk` no Startup e inicia o proxy local da aba Contas.

## Proxy local (sem o código-fonte do Kore)

O Kore 1.0.20 instalado não tem o proxy `/api/astral/*` no daemon (a rota só existe em builds mais novos do Kore), então a aba Contas usa o **proxy local do plugin**:

- Ouve só em `127.0.0.1:41991` e repassa a allowlist `/api/astral/*` para o admin do AstralHub em `127.0.0.1:4319`, com `Origin` loopback aceito pelo AstralHub
- Mesma allowlist do daemon: `accounts`, `accounts/:id`, `accounts/:id/test|suspend`, `providers`, `providers/:provider`, `login/opencode/start|state|cancel`
- Valida `Host` loopback e `Origin` (`null`, `file://`, `app://`, `oc://`, `opencode://`, `tauri://` ou `http://127.0.0.1:<porta>`/`http://localhost:<porta>`); qualquer outra origem leva `403 forbidden_origin` sem cabeçalhos CORS
- O token admin opcional (`ASTRAL_ADMIN_TOKEN`) só é enviado ao AstralHub, nunca ao renderer
- Instalado e iniciado pelo `install-watcher.bat` ou pelo `install.bat`; removido pelo `uninstall-watcher.bat`. Não precisa de administrador, de `D:\Kore\source` nem de recompilar o `Kore.exe`
- Variáveis de ambiente opcionais para teste/depuração: `ASTRAL_PROXY_PORT` (padrão `41991`), `ASTRAL_ADMIN_PORT` (padrão `4319`), `ASTRAL_ADMIN_TOKEN`, `ASTRAL_PROXY_DEBUG=1`

## Contas (aba do plugin)

A aba **Contas** gerencia o cadastro de contas do AstralHub sem abrir o app:

- **Lista por provedor** com rota (Direta/WARP 1–5), peso, concorrência, estado e suspensão
- **Adicionar conta**: provedor, rótulo, credencial (API key/token), rota, peso, concorrência e "já adicionar ativa"
- **Editar inline**: rótulo, rota, peso, concorrência e `baseUrl`
- **Testar**, **ativar/desativar**, **suspender por 30 min** e **excluir** (confirmação em duas etapas)
- **Estratégia por provedor** (`fallback`/`round-robin`), `baseUrl` e API key opcional do provedor
- **Entrar com OpenCode**: device login (`/api/login/opencode/start|state|cancel`) — autoriza no navegador e a conta já entra no AstralHub

A aba Contas tenta primeiro o daemon do Kore em `127.0.0.1:41990` (`/api/astral/*`). Se o build em execução não tiver essa rota (caso do Kore 1.0.20), cai automaticamente no proxy local do plugin em `127.0.0.1:41991`, instalado pelo `install-watcher.bat` / `install.bat`. Se nenhum dos dois responder, a aba mostra `proxy_missing` e manda rodar o instalador de novo na aba Instalar. Não é preciso `D:\Kore\source` nem recompilar o Kore. O AstralHub também precisa estar aberto em `127.0.0.1:4319`.

## Guia (aba do plugin)

- **FAQ** baseado no guia oficial atualizado: para que serve o plugin, como configurar contas, como aumentar o tempo de uso com Combos, se o uso é infinito, se precisa do AstralHub instalado e se precisa do app da Cloudflare para o WARP
- **Endpoints locais**: global (`/v1`), por provider (`/<provider>/v1`) e combos (`/combos/v1`)
- **7 provedores** com método de cadastro, estratégia (round-robin/fallback), mapa de rotas (Direta + WARP 1–5), contas recomendadas/máximas e quota
- **Combos** com as duas estratégias explicadas na prática
- **Passo-a-passo**, **regras de ouro** do guia oficial e **problemas comuns**

## Instalação

**No Kore** → `Plugins (Vercel)` → busque por `AstralHub Bridge` → `Instalar`. O botão flutuante aparece no canto inferior direito.

## Permissões usadas

- `ui.inject` — injeta o botão flutuante e o modal
- `ui.network` — fala com AstralHub (`127.0.0.1:4319`), com o Kore daemon (`127.0.0.1:41990`, incluindo o proxy `/api/astral/*`), com o proxy local da aba Contas (`127.0.0.1:41991`) e com o OpenCode in-process via `opencode://`
- `storage.read` — declarada no manifesto; o código atual não lê storage (mantida para compatibilidade de manifesto)

## Créditos

- [Kore / OpenNexus](https://github.com/RyanNXZ9/Kore) — RyanNXZ9
- [AstralHub](https://github.com/saimuelbr/astralhub) — saimuelbr

## Licença

MIT.
