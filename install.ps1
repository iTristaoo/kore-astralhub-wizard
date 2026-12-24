# AstralHub Bridge - instalador 1-clique (modelos individuais + combos)
# Le /v1/models e /combos/v1/models do AstralHub e mescla os providers
# "astralhub" e "astralhub-combos" no opencode.json.
# Companion do plugin https://github.com/iTristaoo/kore-astralhub-wizard

$ErrorActionPreference = 'Stop'

$astral  = 'http://127.0.0.1:4319'
if ($env:ASTRAL_HUB_URL) { $astral = $env:ASTRAL_HUB_URL.TrimEnd('/') }
$cfgPath = Join-Path $HOME '.config\opencode\opencode.json'

Write-Host ''
Write-Host '===============================================' -ForegroundColor Cyan
Write-Host '  AstralHub Bridge - Instalador' -ForegroundColor Cyan
Write-Host '===============================================' -ForegroundColor Cyan
Write-Host ''

# ---- 1. Confirma que o AstralHub esta rodando ----
Write-Host "[1/4] Verificando AstralHub em $astral..."
try {
    $live = Invoke-WebRequest -Uri ("$astral/live") -TimeoutSec 3 -UseBasicParsing
    if ($live.StatusCode -ne 200) { throw 'HTTP ' + $live.StatusCode }
    Write-Host '      OK - AstralHub esta rodando.' -ForegroundColor Green
}
catch {
    Write-Host '      ERRO - AstralHub nao esta rodando!' -ForegroundColor Red
    Write-Host '      Abra o AstralHub primeiro e rode esse instalador de novo.' -ForegroundColor Yellow
    exit 1
}

# ---- 2. Baixa lista de modelos e combos ----
Write-Host ''
Write-Host '[2/4] Baixando modelos e combos do AstralHub...'
try {
    $r = Invoke-WebRequest -Uri ("$astral/v1/models") -TimeoutSec 10 -UseBasicParsing
    $modelsData = $r.Content | ConvertFrom-Json
    $models = @($modelsData.data)
    if ($models.Count -eq 0) { throw 'lista vazia' }
    Write-Host ("      OK - {0} modelos disponiveis." -f $models.Count) -ForegroundColor Green
}
catch {
    Write-Host '      ERRO - sem modelos no AstralHub.' -ForegroundColor Red
    Write-Host '      Crie pelo menos 1 conta em algum provider no AstralHub.' -ForegroundColor Yellow
    exit 1
}

$combos = @()
$combosFetched = $false
try {
    $combosRes = $null
    foreach ($ep in @("$astral/combos/v1/models", "$astral/combos/v1")) {
        try {
            $combosRes = Invoke-WebRequest -Uri $ep -TimeoutSec 10 -UseBasicParsing
            if ($combosRes) { break }
        } catch {}
    }
    if ($combosRes) {
        $combosFetched = $true
        if ($combosRes.Content) {
            $combosData = $combosRes.Content | ConvertFrom-Json
            if ($null -ne $combosData.data) { $combos = @($combosData.data) }
            elseif ($null -ne $combosData.combos) { $combos = @($combosData.combos) }
            elseif ($combosData -is [System.Array]) { $combos = @($combosData) }
        }
        Write-Host ("      OK - {0} combos disponiveis." -f $combos.Count) -ForegroundColor Green
    }
    else {
        Write-Host '      AVISO - nao consegui ler os combos; bloco atual (se houver) sera preservado.' -ForegroundColor Yellow
    }
}
catch {
    Write-Host '      AVISO - nao consegui ler os combos; bloco atual (se houver) sera preservado.' -ForegroundColor Yellow
}

# Rotulos amigaveis dos providers upstream
$labels = @{
    'nvidia'      = 'NVIDIA NIM'
    'opencode'    = 'OpenCode'
    'tokenharbor' = 'TokenHarbor'
    'sandbase'    = 'SandBase'
    'tokenrouter' = 'TokenRouter'
    'numes'       = 'Numes.ai'
    'ccode'       = 'CCode'
}

# Deduplica por 'name' (o AstralHub expoe cada modelo 2x: id curto 'big-pickle'
# e id com prefixo 'opencode/big-pickle' - ambos mesmo name). Mantem o de id mais curto.
$seenName = @{}
$deduped = @()
$byLen = $models | Sort-Object { ($_.id -as [string]).Length }
foreach ($m in $byLen) {
    if (-not $m.id) { continue }
    $nameKey = if ($m.name) { [string]$m.name } else { [string]$m.id }
    if ($seenName.ContainsKey($nameKey)) { continue }
    $seenName[$nameKey] = $true
    $deduped += $m
}
$removed = $models.Count - $deduped.Count
if ($removed -gt 0) { Write-Host ("      Removidos {0} modelos duplicados (mesmo name)." -f $removed) -ForegroundColor DarkYellow }

# Monta o mapa de models no formato que o opencode.json espera
$modelsHash = [ordered]@{}
foreach ($m in $deduped) {
    $baseName = if ($m.name) { $m.name } else { $m.id }
    $owner = if ($m.owned_by) { $m.owned_by } else { $m.provider }
    $label = $null
    if ($owner -and $labels.ContainsKey($owner)) { $label = $labels[$owner] }
    $displayName = if ($label) { "$baseName ($label)" } else { "$baseName" }
    $modelsHash[$m.id] = @{ name = $displayName }
}

$combosHash = [ordered]@{}
foreach ($c in $combos) {
    $cid = $null
    if ($c -is [string]) { $cid = $c }
    elseif ($c.id) { $cid = [string]$c.id }
    elseif ($c.name) { $cid = [string]$c.name }
    if (-not $cid) { continue }
    $cname = if (($c -isnot [string]) -and $c.name) { [string]$c.name } else { $cid }
    $combosHash[$cid] = @{ name = $cname }
}

# Converte PSCustomObject recursivamente em ordered hashtable (pra preservar ordem no ConvertTo-Json de volta)
function ConvertTo-OrderedHashtable($o) {
    if ($null -eq $o) { return $null }
    if ($o -is [System.Collections.IDictionary]) {
        $h = [ordered]@{}
        foreach ($k in $o.Keys) { $h[[string]$k] = ConvertTo-OrderedHashtable $o[$k] }
        return $h
    }
    if ($o -is [System.Management.Automation.PSCustomObject]) {
        $h = [ordered]@{}
        foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = ConvertTo-OrderedHashtable $p.Value }
        return $h
    }
    if ($o -is [System.Collections.IEnumerable] -and -not ($o -is [string])) {
        $list = @()
        foreach ($i in $o) { $list += , (ConvertTo-OrderedHashtable $i) }
        return $list
    }
    return $o
}

# ---- 3. Le opencode.json atual ----
Write-Host ''
Write-Host "[3/4] Lendo $cfgPath"
$cfg = [ordered]@{}
if (Test-Path $cfgPath) {
    try {
        $raw = Get-Content $cfgPath -Raw -Encoding UTF8
        if ($raw.Trim()) {
            $parsed = $raw | ConvertFrom-Json
            $cfg = ConvertTo-OrderedHashtable $parsed
        }
        Write-Host '      OK - config atual carregada.' -ForegroundColor Green
    }
    catch {
        Write-Host '      AVISO - opencode.json com JSON invalido; criando um novo.' -ForegroundColor Yellow
        $cfg = [ordered]@{}
    }
}
else {
    Write-Host '      Sem config atual - criando um novo.'
}

# Garante que providers existe como dicionario
if (-not $cfg.Contains('providers') -or $cfg['providers'] -isnot [System.Collections.IDictionary]) {
    $cfg['providers'] = [ordered]@{}
}

# Preserva apiKey customizada se ja tiver
$existingKey = 'astral-local'
if ($cfg['providers'].Contains('astralhub')) {
    $prev = $cfg['providers']['astralhub']
    if ($prev -is [System.Collections.IDictionary] -and $prev.Contains('settings') -and $prev['settings'].Contains('apiKey')) {
        $k = [string]$prev['settings']['apiKey']
        if ($k.Trim()) { $existingKey = $k }
    }
}

# Monta o bloco astralhub completo (modelos individuais)
$cfg['providers']['astralhub'] = [ordered]@{
    name     = 'AstralHub (Kore)'
    package  = '@ai-sdk/openai-compatible'
    settings = [ordered]@{
        baseURL = "$astral/v1"
        apiKey  = $existingKey
    }
    models   = $modelsHash
}

# Combos (modelo virtual roteado pelo AstralHub em /combos/v1)
if (-not $combosFetched) {
    # Leitura falhou: nao apaga um bloco astralhub-combos que ja estivesse configurado.
}
elseif ($combosHash.Count -gt 0) {
    $cfg['providers']['astralhub-combos'] = [ordered]@{
        name     = 'AstralHub Combos'
        package  = '@ai-sdk/openai-compatible'
        settings = [ordered]@{
            baseURL = "$astral/combos/v1"
            apiKey  = $existingKey
        }
        models   = $combosHash
    }
}
elseif ($cfg['providers'].Contains('astralhub-combos')) {
    $cfg['providers'].Remove('astralhub-combos')
}

# ---- 4. Grava atomico ----
Write-Host ''
Write-Host '[4/4] Salvando opencode.json...'
$cfgDir = Split-Path $cfgPath -Parent
if (-not (Test-Path $cfgDir)) { New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null }

$jsonOut = $cfg | ConvertTo-Json -Depth 20
$tmp = $cfgPath + '.astral.tmp'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText($tmp, $jsonOut, $utf8NoBom)
Move-Item -Path $tmp -Destination $cfgPath -Force
Write-Host '      OK - gravado (atomic rename, UTF-8 sem BOM).' -ForegroundColor Green

Write-Host ''
Write-Host '===============================================' -ForegroundColor Cyan
Write-Host ("  Instalado! {0} modelos e {1} combos ativos." -f $modelsHash.Count, $combosHash.Count) -ForegroundColor Green
Write-Host '===============================================' -ForegroundColor Cyan
Write-Host ''
Write-Host 'Proximo passo:' -ForegroundColor Yellow
Write-Host '  1. Abra uma CONVERSA NOVA no OpenCode (ou feche e abra de novo)'
Write-Host '  2. Clique no seletor de modelo (Build > ...)'
Write-Host '  3. Procure os grupos "AstralHub (Kore)" e "AstralHub Combos"'
Write-Host ''
