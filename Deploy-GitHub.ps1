# One-time setup: creates the public GitHub repo yahoo-buck-blader, uploads the files, stores the
# ntfy topic as a secret, connects this PC to the shared state and starts the first workflow run.
# Run:  powershell -ExecutionPolicy Bypass -File Deploy-GitHub.ps1
$ErrorActionPreference = 'Stop'
$gh   = (Get-Command gh).Source
$dir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$user = (& $gh api user --jq .login).Trim()
$repo = "$user/yahoo-buck-blader"

$localFile = Join-Path $dir 'local.json'
if (-not (Test-Path $localFile)) { & node (Join-Path $dir 'check.mjs') --dry | Out-Null }  # generates the ntfy topic
$local = Get-Content $localFile -Raw | ConvertFrom-Json
if (-not $local.ntfyTopic) { throw "ntfyTopic tidak ada di local.json" }

$ErrorActionPreference = 'Continue'
& $gh repo view $repo --json name *> $null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if ($exists) { Write-Host "Repo $repo sudah ada. Hapus atau ganti nama dulu, lalu jalankan lagi."; exit 1 }

Write-Host "Membuat repo public $repo ..."
& $gh repo create $repo --public --description "Yahoo! Auctions JP watcher for Tamiya Buck Blader (ntfy)"
if ($LASTEXITCODE -ne 0) { exit 1 }
Start-Sleep -Seconds 3

function Put([string]$path, [string]$file) {
    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $dir $file)))
    $tmp = [IO.Path]::GetTempFileName()
    [IO.File]::WriteAllText($tmp, (@{ message = "Add $path"; content = $b64 } | ConvertTo-Json -Compress))
    & $gh api -X PUT "repos/$repo/contents/$path" --input $tmp --silent
    $ok = ($LASTEXITCODE -eq 0)
    Remove-Item $tmp
    if (-not $ok) { throw "Gagal mengunggah $path" }
    Write-Host "  terunggah: $path"
}
Put 'README.md'             'README.md'
Put 'config.json'           'config.json'
Put 'check.mjs'             'check.mjs'
Put '.gitignore'            '.gitignore'
Put 'toast.ps1'             'toast.ps1'
Put 'Start.bat'             'Start.bat'
Put 'StartHidden.vbs'       'StartHidden.vbs'
Put 'AutoStart-Install.bat' 'AutoStart-Install.bat'
Put 'Deploy-GitHub.ps1'     'Deploy-GitHub.ps1'

# The topic goes in as a secret before the workflow file, so the first scheduled run already has it.
& $gh secret set NTFY_TOPIC --repo $repo --body $local.ntfyTopic
if ($LASTEXITCODE -ne 0) { throw "Gagal menyimpan secret NTFY_TOPIC" }
Put '.github/workflows/yahoo-watch.yml' 'github\watch.yml'

$local | Add-Member -NotePropertyName githubRepo -NotePropertyValue $repo -Force
$local | Add-Member -NotePropertyName loopMinutes -NotePropertyValue 5 -Force
[IO.File]::WriteAllText($localFile, ($local | ConvertTo-Json))
Write-Host "PC tersambung ke catatan bersama di $repo."

Start-Sleep -Seconds 5
& $gh workflow run yahoo-watch.yml --repo $repo
Write-Host ""
Write-Host "Selesai. Workflow pertama sedang berjalan: https://github.com/$repo/actions"
Write-Host "Topic ntfy untuk di-subscribe di HP: $($local.ntfyTopic)"
