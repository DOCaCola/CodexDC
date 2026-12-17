import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const asset = fileURLToPath(new URL("../assets/windows-install-msix.ps1", import.meta.url));

test("MSIX deployment only closes target processes after consent and restores the package service", {
  skip: process.platform !== "win32",
}, () => {
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $tokens = $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:CODEXDC_TEST_MSIX_SCRIPT, [ref]$tokens, [ref]$errors)
    if ($errors.Count -ne 0) { throw ($errors | Out-String) }
    $functions = $ast.FindAll({param($entry) $entry -is [System.Management.Automation.Language.FunctionDefinitionAst]}, $false)
    . ([scriptblock]::Create(($functions.Extent.Text -join [Environment]::NewLine)))

    $stream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes('package'))
    try {
        Assert-CodexPackageHash $stream '${createHash("sha256").update("package").digest("hex")}'
        if ($stream.Position -ne 0) { throw 'The package must be rewound for manifest verification' }
        try {
            Assert-CodexPackageHash $stream '${createHash("sha256").update("changed").digest("hex")}'
            throw 'A mismatched package was accepted'
        } catch {
            if ($_.Exception.Message -notlike '*SHA-256 from Microsoft*') { throw }
        }
    } finally { $stream.Dispose() }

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
    $launcherWriter = [pscustomobject]@{}
    $launcherWriter | Add-Member -MemberType ScriptMethod -Name WriteLine -Value {
        param([string]$Line)
        if (($Line | ConvertFrom-Json).type -ne 'in-use') { throw 'unexpected launcher message' }
        $global:deployments.Add('confirm')
    }
    $launcherReader = [pscustomobject]@{}
    $launcherReader | Add-Member -MemberType ScriptMethod -Name ReadLine -Value {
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

test("the launcher can approve an in-use retry after the MSIX manifest is read", {
  skip: process.platform !== "win32",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "codexdc-msix-retry-"));
  const pipeName = `CodexDC.TestMsix.${randomUUID()}`;
  const nonce = randomUUID();
  const server = createServer();
  let socket: Socket | undefined;
  try {
    server.listen(`\\\\.\\pipe\\${pipeName}`);
    await once(server, "listening");
    const connected = once(server, "connection") as Promise<[Socket]>;
    const script = String.raw`
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.IO.Compression
      $path = $env:CODEXDC_TEST_MSIX_PATH
      $file = [IO.File]::Open($path, 'CreateNew')
      try {
        $zip = [IO.Compression.ZipArchive]::new($file, 'Create', $true)
        try {
          $manifest = [IO.StreamWriter]::new($zip.CreateEntry('AppxManifest.xml').Open())
          try {
            $manifest.Write('<Package><Identity Name="OpenAI.Codex" Publisher="CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B" Version="26.1209.4107.0" ProcessorArchitecture="x64"/></Package>')
          } finally { $manifest.Dispose() }
        } finally { $zip.Dispose() }
      } finally { $file.Dispose() }

      $mock = New-Module -Name Appx {
        function Get-AppxPackage([string]$Name) {}
        function Add-AppxPackage([string]$Path, [switch]$ForceTargetApplicationShutdown) {
          if (!$ForceTargetApplicationShutdown) {
            throw [Runtime.InteropServices.COMException]::new('package is in use', [int]0x80073D02)
          }
          [Console]::WriteLine('Forced retry ran')
        }
        Export-ModuleMember -Function Get-AppxPackage, Add-AppxPackage
      }
      Import-Module $mock
      function Import-Module($Name) {
        if ($Name -notlike '*\Appx.psd1') { throw 'Unexpected module import' }
      }
      $algorithm = [Security.Cryptography.SHA256]::Create()
      try { $digest = $algorithm.ComputeHash([IO.File]::ReadAllBytes($path)) }
      finally { $algorithm.Dispose() }
      $arguments = @{
        PackagePath = $path
        PackageVersion = '26.1209.4107.0'
        Architecture = 'x64'
        Sha256 = [BitConverter]::ToString($digest).Replace('-', '')
        ExpectedSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        LauncherPipe = $env:CODEXDC_TEST_MSIX_PIPE
        LauncherPid = ${process.pid}
        LauncherNonce = $env:CODEXDC_TEST_MSIX_NONCE
      }
      & $env:CODEXDC_TEST_MSIX_SCRIPT @arguments
      exit $LASTEXITCODE`;
    const installer = promisify(execFile)("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ], {
      encoding: "utf8", windowsHide: true, timeout: 15_000,
      env: {
        ...process.env, CODEXDC_TEST_MSIX_SCRIPT: asset, CODEXDC_TEST_MSIX_PATH: join(root, "fixture.msix"),
        CODEXDC_TEST_MSIX_PIPE: pipeName, CODEXDC_TEST_MSIX_NONCE: nonce,
      },
    });
    [socket] = await Promise.race([
      connected, installer.then(() => { throw new Error("Installer exited before connecting to the launch console."); }),
    ]);
    const messages: unknown[] = [];
    for await (const line of createInterface({ input: socket, crlfDelay: Infinity })) {
      const event = JSON.parse(line);
      messages.push(event);
      if (event.type === "in-use") socket.write("retry\n");
    }
    assert.deepEqual(messages, [{ type: "hello", message: nonce }, { type: "in-use", message: "" }]);
    assert.equal((await installer).stdout.trim(), "Forced retry ran");
  } finally {
    socket?.destroy();
    server.close();
    rmSync(root, { force: true, recursive: true });
  }
});
