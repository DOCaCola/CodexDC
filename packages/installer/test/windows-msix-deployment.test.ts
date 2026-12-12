import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("MSIX deployment only closes target processes after consent and restores the package service", {
  skip: process.platform !== "win32",
}, () => {
  const asset = fileURLToPath(new URL("../assets/windows-install-msix.ps1", import.meta.url));
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $tokens = $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:CODEXDC_TEST_MSIX_SCRIPT, [ref]$tokens, [ref]$errors)
    if ($errors.Count -ne 0) { throw ($errors | Out-String) }
    $functions = $ast.FindAll({param($entry) $entry -is [System.Management.Automation.Language.FunctionDefinitionAst]}, $false)
    . ([scriptblock]::Create(($functions.Extent.Text -join [Environment]::NewLine)))

    $global:deployments = [System.Collections.Generic.List[string]]::new()
    $mock = New-Module -Name Appx {
        function Add-AppxPackage([string]$Path, [switch]$ForceTargetApplicationShutdown) {
            $global:deployments.Add($(if ($ForceTargetApplicationShutdown) { 'force-target' } else { 'normal' }))
            switch ($global:scenario) {
                'normal' { return }
                'other-error' { throw 'unrelated deployment failure' }
                'retry-error' { if ($ForceTargetApplicationShutdown) { throw 'retry failed' } }
            }
            if (!$ForceTargetApplicationShutdown) {
                throw [Runtime.InteropServices.COMException]::new('package is in use', [int]0x80073D02)
            }
        }
        Export-ModuleMember -Function Add-AppxPackage
    }
    Import-Module $mock
    $writer = [pscustomobject]@{}
    $writer | Add-Member -MemberType ScriptMethod -Name WriteLine -Value {
        param([string]$Line)
        if (($Line | ConvertFrom-Json).type -ne 'in-use') { throw 'unexpected launcher message' }
        $global:deployments.Add('confirm')
    }
    $reader = [pscustomobject]@{}
    $reader | Add-Member -MemberType ScriptMethod -Name ReadLine -Value {
        switch ($global:scenario) {
            'declined' { return 'skip' }
            'disconnected' { return $null }
            default { return 'retry' }
        }
    }
    function Get-InstalledCodexPackage {
        [pscustomobject]@{Version=[version]'26.1201.5006.0'; InstallLocation='C:\WindowsApps\Codex'}
    }
    function Get-CimInstance {
        $path = if ($global:scenario -eq 'different-service') { 'C:\Other\service.exe' }
            else { '"C:\WindowsApps\Codex\app\resources\codex-windows-sandbox-service.exe"' }
        [pscustomobject]@{State='Running'; PathName=$path}
    }
    function Get-Service([string]$Name) {
        if ($Name -ne 'CodexSandboxService.OpenAI.Codex') { throw 'unexpected service' }
        $controller = [pscustomobject]@{}
        $controller | Add-Member -MemberType ScriptMethod -Name WaitForStatus -Value {
            $global:deployments.Add('wait')
        }
        return $controller
    }
    function Stop-Service($InputObject, [switch]$NoWait) { $global:deployments.Add('stop') }
    function Start-Service([string]$Name) { $global:deployments.Add('start') }

    $results = [ordered]@{}
    foreach ($case in 'normal', 'declined', 'disconnected', 'retry', 'retry-error', 'other-error', 'different-service') {
        $global:scenario = $case
        $global:deployments.Clear()
        try { $outcome = Install-CodexPackage 'unused.msix' ([version]'26.1209.2433.0') }
        catch { $outcome = $_.Exception.Message }
        $results[$case] = [ordered]@{outcome=$outcome; calls=$global:deployments.ToArray()}
    }
    ConvertTo-Json -InputObject $results -Depth 4 -Compress`;
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], {
    encoding: "utf8", windowsHide: true, timeout: 15_000, env: { ...process.env, CODEXDC_TEST_MSIX_SCRIPT: asset },
  });
  assert.deepEqual(JSON.parse(output), {
    normal: { outcome: true, calls: ["normal"] },
    declined: { outcome: false, calls: ["normal", "confirm"] },
    disconnected: { outcome: false, calls: ["normal", "confirm"] },
    retry: { outcome: true, calls: ["normal", "confirm", "stop", "wait", "force-target", "start"] },
    "retry-error": { outcome: "retry failed", calls: ["normal", "confirm", "stop", "wait", "force-target", "start"] },
    "other-error": { outcome: "unrelated deployment failure", calls: ["normal"] },
    "different-service": { outcome: true, calls: ["normal", "confirm", "force-target"] },
  });
});
