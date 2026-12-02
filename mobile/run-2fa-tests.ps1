$env:CI = "true"
Set-Location $PSScriptRoot
$runner = Join-Path $PSScriptRoot "node_modules\.bin\jest.cmd"
if (-not (Test-Path $runner)) {
    $runner = Join-Path $PSScriptRoot "node_modules\.bin\jest"
}
& $runner --testPathPattern="two-factor" --watchAll=false --no-coverage --forceExit
exit $LASTEXITCODE
