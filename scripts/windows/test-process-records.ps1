$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lumendock.ps1')

function Assert-Recorded($entry, [bool]$expected) {
  if ((Test-Recorded $entry) -ne $expected) { throw 'Unexpected process-record result.' }
}

$script:SyntheticProcess = $null
function Get-Process { $script:SyntheticProcess }
$record = [pscustomobject]@{ pid = 123; start = 'synthetic' }
Assert-Recorded $null $false
Assert-Recorded $record $false
$script:SyntheticProcess = [pscustomobject]@{ StartTime = $null }
Assert-Recorded $record $false
$script:SyntheticProcess = [pscustomobject]@{ StartTime = [datetime]'2026-01-01T00:00:00Z' }
Assert-Recorded $record $false
$record.start = $script:SyntheticProcess.StartTime.ToUniversalTime().ToString('o')
Assert-Recorded $record $true
function Get-Process { throw 'Synthetic process exited during lookup.' }
Assert-Recorded $record $false
'Process-record regression checks passed.'
