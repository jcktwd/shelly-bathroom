<#
.SYNOPSIS
    Deploys mJS automation scripts to Shelly Gen 4 / Plus devices via local HTTP RPC.

.DESCRIPTION
    Handles chunked OTA code transfer to prevent web server buffer overflow, manages auto-restart 
    flags during flashing, and dynamically injects private LAN IPs from deploy.config.json.

.PARAMETER Target
    The automation target to deploy: 'central', 'mirror', or 'all'. Defaults to 'central'.

.PARAMETER ConfigPath
    Path to configuration JSON. Defaults to './deploy.config.json'.

.EXAMPLE
    .\deploy.ps1 -Target central
    .\deploy.ps1 -Target mirror
    .\deploy.ps1 -Target all
#>

param(
    [ValidateSet("central", "mirror", "all")]
    [string]$Target = "central",
    [string]$ConfigPath = (Join-Path $PSScriptRoot "deploy.config.json")
)

function Deploy-ShellyScript {
    param(
        [string]$DeviceIp,
        [int]$ScriptId,
        [string]$FilePath,
        [hashtable]$PeerIps
    )

    if (-not (Test-Path $FilePath)) {
        Write-Error "Script file not found: $FilePath"
        return $false
    }

    Write-Host "`n========================================================" -ForegroundColor Cyan
    Write-Host " Deploying to Shelly at $DeviceIp (Script ID: $ScriptId)" -ForegroundColor Cyan
    Write-Host " Source: $FilePath" -ForegroundColor Cyan
    Write-Host "========================================================" -ForegroundColor Cyan

    $resolvedPath = (Resolve-Path $FilePath).ProviderPath
    $code = [System.IO.File]::ReadAllText($resolvedPath, [System.Text.Encoding]::UTF8)

    # In-memory IP injection: Anchor to property key so configured IPs cannot collide with later placeholders
    if ($PeerIps) {
        Write-Host "Injecting local network peer IPs..." -ForegroundColor Yellow
        if ($PeerIps.ContainsKey("plinthIP")) {
            $code = $code -replace '(plinthIP:\s*)"192\.168\.1\.101"', "`$1`"$($PeerIps["plinthIP"])`""
        }
        if ($PeerIps.ContainsKey("towelRailIP")) {
            $code = $code -replace '(towelRailIP:\s*)"192\.168\.1\.102"', "`$1`"$($PeerIps["towelRailIP"])`""
        }
        if ($PeerIps.ContainsKey("mirrorIP")) {
            $code = $code -replace '(mirrorIP:\s*)"192\.168\.1\.103"', "`$1`"$($PeerIps["mirrorIP"])`""
        }
    }

    Write-Host "Raw file size: $($code.Length) characters"

    # Strip comments and leading whitespace at upload time to minimize mJS RAM/flash footprint
    $code = [regex]::Replace($code, '/\*[\s\S]*?\*/', '')
    $code = [regex]::Replace($code, '(?m)^[ \t]*//.*$', '')
    $code = [regex]::Replace($code, '(?m)^[ \t]+', '')
    $code = [regex]::Replace($code, '(?m)^\s*[\r\n]+', '')
    $code = ($code -replace "`r`n", "`n").Trim() + "`n"

    Write-Host "Compacted payload size: $($code.Length) characters"

    # Local syntax check via node -c if available
    if (Get-Command node -ErrorAction SilentlyContinue) {
        $tmpFile = Join-Path ([System.IO.Path]::GetTempPath()) ("shelly_check_" + [guid]::NewGuid().ToString("N") + ".js")
        try {
            [System.IO.File]::WriteAllText($tmpFile, $code, [System.Text.Encoding]::UTF8)
            & node -c $tmpFile
            if ($LASTEXITCODE -ne 0) {
                Write-Error "Compacted JS failed syntax check! Aborting upload."
                return $false
            }
            Write-Host "Local node -c syntax check passed." -ForegroundColor Green
        } finally {
            if (Test-Path $tmpFile) { Remove-Item $tmpFile -Force }
        }
    }

    # 1. Disable auto-restart and stop script
    Write-Host "Disabling auto-restart and stopping script $ScriptId..."
    try {
        Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.SetConfig" `
            -Body (@{ id = $ScriptId; config = @{ enable = $false } } | ConvertTo-Json) `
            -ContentType "application/json" -TimeoutSec 5 | Out-Null
        $stopRes = Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.Stop" `
            -Body (@{ id = $ScriptId } | ConvertTo-Json) `
            -ContentType "application/json" -TimeoutSec 5
        Write-Host "Stopped: $($stopRes | ConvertTo-Json -Compress)"
    } catch {
        Write-Host "Stop returned: $($_.Exception.Message)"
    }

    Start-Sleep -Milliseconds 800

    # Verify stopped
    try {
        $status = Invoke-RestMethod -Proxy $null -Uri "http://$DeviceIp/rpc/Script.GetStatus?id=$ScriptId" -TimeoutSec 5
        if ($status.running) {
            Write-Error "Script is still running on $DeviceIp! Cannot upload."
            return $false
        }
    } catch {
        Write-Error "Unable to communicate with Shelly at http://${DeviceIp} - $($_.Exception.Message)"
        return $false
    }

    # 2. Idempotent chunked upload with UTF-8 byte-length verification & surrogate-pair safety
    $chunkSize = 1024
    $totalBytes = [System.Text.Encoding]::UTF8.GetByteCount($code)
    $fullUploadOk = $false

    for ($uploadAttempt = 1; $uploadAttempt -le 3; $uploadAttempt++) {
        $offset = 0
        $expectedBytes = 0
        $append = $false
        $aborted = $false

        if ($uploadAttempt -gt 1) {
            Write-Host "Restarting clean full upload from offset 0 (attempt $uploadAttempt/3)..." -ForegroundColor Yellow
            Start-Sleep -Milliseconds 1000
        }

        while ($offset -lt $code.Length) {
            $len = [Math]::Min($chunkSize, $code.Length - $offset)
            # Do not split a UTF-16 surrogate pair across chunk boundaries
            if ($len -gt 1 -and [char]::IsHighSurrogate($code[$offset + $len - 1])) {
                $len--
            }
            $chunk = $code.Substring($offset, $len)
            $chunkBytes = [System.Text.Encoding]::UTF8.GetByteCount($chunk)
            $expectedBytes += $chunkBytes

            $payload = [ordered]@{
                id = $ScriptId
                append = $append
                code = $chunk
            } | ConvertTo-Json -Compress
            $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($payload)

            $putOk = $false
            if (-not $append) {
                # First chunk (append=false) is idempotent; safe to retry
                for ($attempt = 1; $attempt -le 5; $attempt++) {
                    try {
                        $putRes = Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.PutCode" `
                            -Body $payloadBytes -ContentType "application/json; charset=utf-8" -TimeoutSec 10
                        if ($putRes.len -ne $expectedBytes) {
                            throw "Length mismatch: got $($putRes.len), expected $expectedBytes"
                        }
                        Write-Host "Uploaded chunk ($offset to $($offset + $len) of $($code.Length)): bytes=$($putRes.len)/$totalBytes"
                        $putOk = $true
                        break
                    } catch {
                        Write-Host "Attempt $attempt failed for initial chunk: $($_.Exception.Message). Retrying..." -ForegroundColor Yellow
                        Start-Sleep -Milliseconds 800
                    }
                }
            } else {
                # append=true is NOT idempotent on timeout; restart clean upload on any failure/mismatch
                try {
                    $putRes = Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.PutCode" `
                        -Body $payloadBytes -ContentType "application/json; charset=utf-8" -TimeoutSec 10
                    if ($putRes.len -ne $expectedBytes) {
                        throw "Length mismatch: got $($putRes.len), expected $expectedBytes"
                    }
                    Write-Host "Uploaded chunk ($offset to $($offset + $len) of $($code.Length)): bytes=$($putRes.len)/$totalBytes"
                    $putOk = $true
                } catch {
                    Write-Host "Append failed at offset ${offset}: $($_.Exception.Message). Will restart cleanly from offset 0." -ForegroundColor Yellow
                }
            }

            if (-not $putOk) {
                $aborted = $true
                break
            }

            $offset += $len
            if (-not $append) {
                Start-Sleep -Milliseconds 500  # Settle time for initial flash sector erase
            } else {
                Start-Sleep -Milliseconds 120
            }
            $append = $true
        }

        if (-not $aborted -and $expectedBytes -eq $totalBytes) {
            $fullUploadOk = $true
            break
        }
    }

    if (-not $fullUploadOk) {
        Write-Warning "Upload aborted! Script $ScriptId on $DeviceIp may be partially written and is currently STOPPED/DISABLED."
        Write-Error "Failed to complete verified upload to $DeviceIp after 3 attempts."
        return $false
    }

    Start-Sleep -Milliseconds 500

    # 3. Re-enable auto-start and launch script
    try {
        Write-Host "Re-enabling auto-start..."
        Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.SetConfig" `
            -Body (@{ id = $ScriptId; config = @{ enable = $true } } | ConvertTo-Json) `
            -ContentType "application/json" -TimeoutSec 5 | Out-Null

        Write-Host "Starting script $ScriptId..."
        $startRes = Invoke-RestMethod -Proxy $null -Method Post -Uri "http://$DeviceIp/rpc/Script.Start" `
            -Body (@{ id = $ScriptId } | ConvertTo-Json) `
            -ContentType "application/json" -TimeoutSec 5
        Write-Host "Started: $($startRes | ConvertTo-Json -Compress)"
    } catch {
        Write-Error "Failed to enable/start script $ScriptId on ${DeviceIp}: $($_.Exception.Message)"
        return $false
    }

    Start-Sleep -Seconds 4

    # 4. Check status and fail if script did not stay running
    try {
        $status = Invoke-RestMethod -Proxy $null -Uri "http://$DeviceIp/rpc/Script.GetStatus?id=$ScriptId" -TimeoutSec 5
    } catch {
        Write-Error "Failed to read script status on ${DeviceIp}: $($_.Exception.Message)"
        return $false
    }

    if (-not $status.running) {
        Write-Error "Script $ScriptId on $DeviceIp is NOT running after start! Errors: $($status.errors -join '; ')"
        return $false
    }
    Write-Host "Live Status: running=$($status.running) mem_used=$($status.mem_used) cpu=$($status.cpu)" -ForegroundColor Green

    # 5. Verify /script/1/status telemetry endpoint
    try {
        $telemetry = Invoke-RestMethod -Proxy $null -Uri "http://$DeviceIp/script/$ScriptId/status" -TimeoutSec 5
        $tJson = $telemetry | ConvertTo-Json -Compress
        Write-Host "Telemetry endpoint verified: $($tJson.Substring(0, [Math]::Min(120, $tJson.Length)))..." -ForegroundColor Green
    } catch {
        Write-Host "Telemetry endpoint not yet responding: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    return $true
}

# Load configuration
$exampleConfigPath = Join-Path $PSScriptRoot "deploy.config.example.json"
if (Test-Path $ConfigPath) {
    Write-Host "Loading configuration from $ConfigPath" -ForegroundColor DarkCyan
    $cfg = Get-Content -Raw -Path $ConfigPath | ConvertFrom-Json
} elseif (Test-Path $exampleConfigPath) {
    Write-Host "Warning: deploy.config.json not found. Using defaults from deploy.config.example.json" -ForegroundColor Yellow
    $cfg = Get-Content -Raw -Path $exampleConfigPath | ConvertFrom-Json
} else {
    Write-Error "No configuration file found. Copy deploy.config.example.json to deploy.config.json and set your device IPs."
    exit 1
}

# Convert peers PSCustomObject to hashtable if present
$peerIps = @{}
if ($cfg.peers) {
    foreach ($prop in $cfg.peers.PSObject.Properties) {
        $peerIps[$prop.Name] = $prop.Value
    }
}

$ok = $true
if ($Target -eq "central" -or $Target -eq "all") {
    $res = Deploy-ShellyScript -DeviceIp $cfg.central.ip -ScriptId $cfg.central.scriptId `
        -FilePath (Join-Path $PSScriptRoot "scripts\central_controller.js") -PeerIps $peerIps
    if (-not $res) { $ok = $false }
}

if ($Target -eq "mirror" -or $Target -eq "all") {
    $res = Deploy-ShellyScript -DeviceIp $cfg.mirror.ip -ScriptId $cfg.mirror.scriptId `
        -FilePath (Join-Path $PSScriptRoot "scripts\vanity_mirror_controller.js")
    if (-not $res) { $ok = $false }
}

if (-not $ok) {
    Write-Error "Deployment failed."
    exit 1
}

Write-Host "`nDeployment completed successfully." -ForegroundColor Green
