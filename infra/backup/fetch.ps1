# Fetches the encrypted backups that are not here yet, checks each one's size and SHA-256, and tells the host that it has them. It
# deletes nothing, neither there nor here. For Windows PowerShell 5.1 and its built-in ssh; elsewhere: fetch.sh. Needs no right on
# this computer.
#
#   powershell -ExecutionPolicy RemoteSigned -File fetch.ps1 -From closari-fetch@<host> -To <folder> [-Key <key file>]
#
# By hand, or once a day by the Task Scheduler. The host must be known before: ssh -i <key file> closari-fetch@<host> list
param(
  [Parameter(Mandatory = $true)][string]$From,
  [Parameter(Mandatory = $true)][string]$To,
  [string]$Key = (Join-Path $env:USERPROFILE '.ssh\closari_fetch'),
  [string]$Ssh = 'ssh.exe'
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$line = '^([0-9]+) ([0-9a-f]{64}) (closari-(?:nightly|weekly)-[0-9]{8}T[0-9]{6}Z\.dump\.age)$'
if ($From -notmatch '^[A-Za-z0-9._-]+@[A-Za-z0-9._:-]+$') { Write-Output 'FAILED: -From is <user>@<host>'; exit 2 }

New-Item -ItemType Directory -Force -Path $To | Out-Null
$To = (Resolve-Path -LiteralPath $To).ProviderPath
$part = Join-Path $To '.closari-fetch.part'
$listed = Join-Path $To '.closari-fetch.list'
$nothing = Join-Path $To '.closari-fetch.empty'

# ssh writes straight into the file. A pipe or ">" of PowerShell 5.1 would turn the bytes into text and break them.
function Invoke-Ssh([string]$Ask, [string]$Out) {
  $a = '-i "{0}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 {1} "{2}"' -f $Key, $From, $Ask
  $p = Start-Process -FilePath $Ssh -ArgumentList $a -NoNewWindow -Wait -PassThru -RedirectStandardInput $nothing -RedirectStandardOutput $Out
  return ($p.ExitCode -eq 0)
}
function Test-Backup([string]$File, [long]$Size, [string]$Sum) {
  if ((Get-Item -LiteralPath $File -Force).Length -ne $Size) { return $false }
  return ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Sum)
}

$bad = $false
$new = 0
$last = $null
try {
  [IO.File]::WriteAllBytes($nothing, (New-Object byte[] 0))
  if (-not (Invoke-Ssh 'list' $listed)) { Write-Output 'FAILED: the host does not give its list'; exit 1 }
  $lines = @([IO.File]::ReadAllLines($listed) | Where-Object { $_ -ne '' })
  if ($lines.Count -eq 0) { Write-Output 'FAILED: the host has no backups'; exit 1 }
  foreach ($l in $lines) {
    # The names come from another computer: nothing but a backup's own name may become a file here.
    if ($l -cnotmatch $line) { Write-Output "FAILED: the host's list has a line that is no backup"; exit 1 }
    $size = [long]$Matches[1]
    $sum = $Matches[2]
    $name = $Matches[3]
    $last = $name
    $file = Join-Path $To $name
    if (Test-Path -LiteralPath $file) {
      if (-not (Test-Backup $file $size $sum)) {
        Write-Output "DIFFERENT: $file is not what the host has. Move it away and run this again"
        $bad = $true
      }
      continue
    }
    if ((Invoke-Ssh "get $name" $part) -and (Test-Backup $part $size $sum)) {
      Move-Item -LiteralPath $part -Destination $file
      $new++
      Write-Output "fetched $name ($size bytes)"
    }
    else {
      Write-Output "FAILED: $name did not arrive whole"
      $bad = $true
    }
  }
  if ($bad) { exit 1 }
  if (-not (Invoke-Ssh "done $last" $listed)) { Write-Output 'FAILED: everything is here, but the host did not take note of it'; exit 1 }
  Write-Output "$new new; everything up to $last is in $To"
}
finally {
  foreach ($f in $part, $listed, $nothing) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force } }
}
