# astral-watcher.ps1 (modelos individuais + combos)
# Fica em loop em background e atualiza o opencode.json automaticamente
# quando o AstralHub ganha/perde modelos ou combos.
#
# Instala com install-watcher.bat; roda escondido via Startup do Windows.

$ErrorActionPreference = 'Continue'

# ---- single-instance guard ----
$mutex = New-Object System.Threading.Mutex($false, 'Global\AstralHubWatcher')
if (-not $mutex.WaitOne(0)) {
    # Outro watcher ja esta rodando
    exit 0
}

# ---- config ----
$astral       = 'http://127.0.0.1:4319'
if ($env:ASTRAL_HUB_URL) { $astral = $env:ASTRAL_HUB_URL.TrimEnd('/') }
$cfgPath      = Join-Path $HOME '.config\opencode\opencode.json'
$logPath      = Join-Path $HOME '.config\opencode\astral-watcher.log'
$pollSeconds  = 20
$logMaxLines  = 500
$logKeepLines = 300

# ---- helpers ----
function Write-Log($msg) {
    try {
        $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
        Add-Content -Path $logPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
        # Rotacao: se passou do max, mantem so as ultimas N linhas
        if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 200000)) {
            $all = Get-Content $logPath -ErrorAction SilentlyContinue
            if ($all.Count -gt $logMaxLines) {
                $kept = $all | Select-Object -Last $logKeepLines
                Set-Content -Path $logPath -Value $kept -Encoding UTF8
            }
        }
    } catch {}
}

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

function Get-RawModels {
    try {
        $r = Invoke-WebRequest -Uri ("$astral/v1/models") -TimeoutSec 5 -UseBasicParsing
        return $r.Content
    } catch {
        return $null
    }
}

function Get-RawCombos {
    # O AstralHub responde os dois caminhos; /combos/v1/models segue o padrao OpenAI.
    foreach ($ep in @("$astral/combos/v1/models", "$astral/combos/v1")) {
        try {
            $r = Invoke-WebRequest -Uri $ep -TimeoutSec 5 -UseBasicParsing
            if ($r.Content) { return $r.Content }
        } catch {}
    }
    return $null
}

function Update-OpencodeConfig($modelsRaw, $combosRaw) {
    $labels = @{
        'nvidia'      = 'NVIDIA NIM'
        'opencode'    = 'OpenCode'
        'tokenharbor' = 'TokenHarbor'
        'sandbase'    = 'SandBase'
        'tokenrouter' = 'TokenRouter'
        'numes'       = 'Numes.ai'
        'ccode'       = 'CCode'
    }

    try {
        $modelsData = $modelsRaw | ConvertFrom-Json
        $models = @($modelsData.data)
        if ($models.Count -eq 0) {
            Write-Log 'skip: AstralHub /v1/models vazio'
            return $false
        }

        # Deduplica por 'name' (AstralHub expoe cada modelo 2x: id curto + id prefixado).
        # Mantem o de id mais curto (mais limpo no seletor do OpenCode).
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

        $modelsHash = [ordered]@{}
        foreach ($m in $deduped) {
            $baseName = if ($m.name) { $m.name } else { $m.id }
            $owner = if ($m.owned_by) { $m.owned_by } else { $m.provider }
            $label = $null
            if ($owner -and $labels.ContainsKey($owner)) { $label = $labels[$owner] }
            $displayName = if ($label) { "$baseName ($label)" } else { "$baseName" }
            $modelsHash[$m.id] = @{ name = $displayName }
        }

        # Combos: GET /combos/v1/models -> { data: [{ id: "<nome do combo>", ... }] }
        $combosHash = [ordered]@{}
        if ($null -ne $combosRaw -and $combosRaw.Trim()) {
            try {
                $cData = $combosRaw | ConvertFrom-Json
                $cList = @()
                if ($null -ne $cData.data) { $cList = @($cData.data) }
                elseif ($null -ne $cData.combos) { $cList = @($cData.combos) }
                elseif ($cData -is [System.Array]) { $cList = @($cData) }

                foreach ($c in $cList) {
                    $cid = $null
                    if ($c -is [string]) { $cid = $c }
                    elseif ($c.id) { $cid = [string]$c.id }
                    elseif ($c.name) { $cid = [string]$c.name }
                    if (-not $cid) { continue }
                    $cname = if (($c -isnot [string]) -and $c.name) { [string]$c.name } else { $cid }
                    $combosHash[$cid] = @{ name = $cname }
                }
            } catch {
                Write-Log "warn: falha ao ler combos: $_"
            }
        }

        $cfg = [ordered]@{}
        if (Test-Path $cfgPath) {
            try {
                $raw = Get-Content $cfgPath -Raw -Encoding UTF8
                if ($raw.Trim()) {
                    $parsed = $raw | ConvertFrom-Json
                    $cfg = ConvertTo-OrderedHashtable $parsed
                }
            } catch {
                Write-Log "warn: opencode.json com JSON invalido, recriando: $_"
                $cfg = [ordered]@{}
            }
        }
        if (-not $cfg.Contains('providers') -or $cfg['providers'] -isnot [System.Collections.IDictionary]) {
            $cfg['providers'] = [ordered]@{}
        }
        $existingKey = 'astral-local'
        if ($cfg['providers'].Contains('astralhub')) {
            $prev = $cfg['providers']['astralhub']
            if ($prev -is [System.Collections.IDictionary] -and $prev.Contains('settings') -and $prev['settings'].Contains('apiKey')) {
                $k = [string]$prev['settings']['apiKey']
                if ($k.Trim()) { $existingKey = $k }
            }
        }

        $cfg['providers']['astralhub'] = [ordered]@{
            name     = 'AstralHub (Kore)'
            package  = '@ai-sdk/openai-compatible'
            settings = [ordered]@{
                baseURL = "$astral/v1"
                apiKey  = $existingKey
            }
            models   = $modelsHash
        }

        if ($null -eq $combosRaw) {
            # Nao conseguiu ler /combos/v1 neste ciclo (timeout/erro): preserva o bloco atual.
        } elseif ($combosHash.Count -gt 0) {
            $cfg['providers']['astralhub-combos'] = [ordered]@{
                name     = 'AstralHub Combos'
                package  = '@ai-sdk/openai-compatible'
                settings = [ordered]@{
                    baseURL = "$astral/combos/v1"
                    apiKey  = $existingKey
                }
                models   = $combosHash
            }
        } elseif ($cfg['providers'].Contains('astralhub-combos')) {
            # O AstralHub respondeu e a lista de combos esta vazia: remove o bloco antigo.
            $cfg['providers'].Remove('astralhub-combos')
        }

        $cfgDir = Split-Path $cfgPath -Parent
        if (-not (Test-Path $cfgDir)) { New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null }
        $jsonOut = $cfg | ConvertTo-Json -Depth 20
        $tmp = $cfgPath + '.astral.tmp'
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::WriteAllText($tmp, $jsonOut, $utf8NoBom)
        Move-Item -Path $tmp -Destination $cfgPath -Force
        Write-Log ("sync: {0} modelos e {1} combos gravados" -f $modelsHash.Count, $combosHash.Count)
        return $true
    } catch {
        Write-Log "erro no sync: $_"
        return $false
    }
}

Write-Log 'watcher started (modelos + combos)'
$lastHash = ''

try {
    while ($true) {
        $raw = Get-RawModels
        $combosRaw = Get-RawCombos
        if ($null -ne $raw) {
            # Hash do conteudo junto (modelos + combos) pra detectar qualquer mudanca
            $combined = $raw + "`n---COMBOS---`n" + ($combosRaw -as [string])
            $md5 = [System.Security.Cryptography.MD5]::Create()
            $hash = [System.BitConverter]::ToString($md5.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($combined))).Replace('-', '')
            $md5.Dispose()

            if ($hash -ne $lastHash) {
                $old = $lastHash
                if (Update-OpencodeConfig $raw $combosRaw) {
                    $lastHash = $hash
                    if ($old -eq '') {
                        Write-Log 'primeiro sync apos boot'
                    } else {
                        Write-Log ("modelos/combos mudaram: hash {0} -> {1}" -f $old.Substring(0,8), $hash.Substring(0,8))
                    }
                }
            }
        }
        Start-Sleep -Seconds $pollSeconds
    }
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
