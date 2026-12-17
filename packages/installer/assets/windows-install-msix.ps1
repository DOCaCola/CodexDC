param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][version]$PackageVersion,
    [Parameter(Mandatory = $true)][ValidateSet('x64', 'arm64')][string]$Architecture,
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{64}$')][string]$Sha256,
    [Parameter(Mandatory = $true)][string]$ExpectedSid,
    [Parameter(Mandatory = $true)][string]$LauncherPipe,
    [Parameter(Mandatory = $true)][uint32]$LauncherPid,
    [Parameter(Mandatory = $true)][string]$LauncherNonce
)

$ErrorActionPreference = 'Stop'

function Assert-CodexLauncherPipe($Pipe, [uint32]$ProcessId) {
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CodexLauncherPipe {
    [DllImport("kernel32.dll")]
    public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
}
'@
    [uint32]$serverPid = 0
    if (![CodexLauncherPipe]::GetNamedPipeServerProcessId($Pipe.SafePipeHandle, [ref]$serverPid) -or $serverPid -ne $ProcessId) {
        throw 'The Windows update helper could not verify the CodexDC launcher.'
    }
}

function Send-CodexLauncherMessage([string]$Type, [string]$Message) {
    $launcherWriter.WriteLine((@{ type = $Type; message = $Message } | ConvertTo-Json -Compress))
}

function Get-InstalledCodexPackage {
    Appx\Get-AppxPackage -Name OpenAI.Codex |
        Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' |
        Sort-Object Version -Descending |
        Select-Object -First 1
}

function Test-PackageInUse($Record) {
    for ($cause = $Record.Exception; $null -ne $cause; $cause = $cause.InnerException) {
        if ($cause.HResult -eq [int]0x80073D02 -or $cause.Message -match '\b0x80073D02\b') { return $true }
    }
    return $Record.FullyQualifiedErrorId -match '\b0x80073D02\b'
}

function Confirm-CodexDeploymentRetry {
    Send-CodexLauncherMessage 'in-use' ''
    return $launcherReader.ReadLine() -ceq 'retry'
}

function Assert-CodexPackageHash([IO.Stream]$Stream, [string]$Expected) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        $actual = [BitConverter]::ToString($algorithm.ComputeHash($Stream)).Replace('-', '')
    } finally { $algorithm.Dispose() }
    if ($actual -ine $Expected) {
        throw 'The downloaded package does not match the SHA-256 from Microsoft.'
    }
    $Stream.Position = 0
}

function Install-CodexPackage([string]$Path, [version]$Version) {
    try {
        Appx\Add-AppxPackage -Path $Path
        return $true
    } catch {
        if (!(Test-PackageInUse $_)) { throw }
    }

    if (!(Confirm-CodexDeploymentRetry)) { return $false }
    $current = Get-InstalledCodexPackage
    if ($current -and $current.Version -ge $Version) { return $true }

    # The packaged service can hold the old MSIX open after all windows close.
    # Match the registered executable to this installation before stopping it.
    $serviceName = 'CodexSandboxService.OpenAI.Codex'
    $restartService = $false
    if ($current) {
        $service = Get-CimInstance Win32_Service -Filter "Name = '$serviceName'"
        $expectedPath = Join-Path $current.InstallLocation 'app\resources\codex-windows-sandbox-service.exe'
        $restartService = $service.State -eq 'Running' -and ([string]$service.PathName).Trim('"') -ieq $expectedPath
    }
    try {
        if ($restartService) {
            $controller = Get-Service -Name $serviceName
            Stop-Service -InputObject $controller -NoWait
            $controller.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
        }
        Appx\Add-AppxPackage -Path $Path -ForceTargetApplicationShutdown
        return $true
    } finally {
        if ($restartService) {
            try { Start-Service -Name $serviceName }
            catch {
                Send-CodexLauncherMessage 'warning' "Windows could not restart the Codex sandbox service. $($_.Exception.Message)"
                $null = $launcherReader.ReadLine()
            }
        }
    }
}

try {
    # The launcher can identify this client but cannot impersonate its elevated token.
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $LauncherPipe, [IO.Pipes.PipeDirection]::InOut,
        [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification)
    $pipe.Connect(5000)
    Assert-CodexLauncherPipe $pipe $LauncherPid
    $encoding = [Text.UTF8Encoding]::new($false)
    $launcherReader = [IO.StreamReader]::new($pipe, $encoding)
    $launcherWriter = [IO.StreamWriter]::new($pipe, $encoding)
    $launcherWriter.AutoFlush = $true
    Send-CodexLauncherMessage 'hello' $LauncherNonce

    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($currentUser.User.Value -ne $ExpectedSid) {
        throw 'Approve UAC as the Windows user who started CodexDC.'
    }

    Import-Module (Join-Path $PSHOME 'Modules\Appx\Appx.psd1')
    $installed = Get-InstalledCodexPackage
    if ($installed -and $installed.Version -ge $PackageVersion) { exit 0 }

    Add-Type -AssemblyName System.IO.Compression
    # Keep the verified file open without write or delete sharing through installation.
    $stream = [IO.File]::Open($PackagePath, 'Open', 'Read', 'Read')
    try {
        Assert-CodexPackageHash $stream $Sha256
        $zip = [IO.Compression.ZipArchive]::new($stream, 'Read', $true)
        try {
            $manifest = $zip.GetEntry('AppxManifest.xml')
            $manifestReader = [IO.StreamReader]::new($manifest.Open())
            try { $identity = ([xml]$manifestReader.ReadToEnd()).Package.Identity }
            finally { $manifestReader.Dispose() }
        } finally { $zip.Dispose() }
        if ($identity.Name -cne 'OpenAI.Codex' -or
            $identity.Publisher -cne 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B' -or
            [version]$identity.Version -ne $PackageVersion -or
            $identity.ProcessorArchitecture -ine $Architecture) {
            throw 'The downloaded MSIX does not match the requested Codex release.'
        }

        # AppX verifies the package signature and registers it for this Windows user.
        if (!(Install-CodexPackage $PackagePath $PackageVersion)) { exit 2 }
    } finally { $stream.Dispose() }
    exit 0
} catch {
    if ($launcherWriter) { Send-CodexLauncherMessage 'error' $_.Exception.Message }
    exit 1
} finally {
    if ($pipe) { $pipe.Dispose() }
}
