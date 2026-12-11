param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][version]$PackageVersion,
    [Parameter(Mandatory = $true)][ValidateSet('x64', 'arm64')][string]$Architecture,
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{64}$')][string]$Sha256,
    [Parameter(Mandatory = $true)][string]$ExpectedSid
)

$ErrorActionPreference = 'Stop'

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
    Add-Type -AssemblyName System.Windows.Forms
    return [Windows.Forms.MessageBox]::Show(
        "Windows reports that the installed Codex package is in use (0x80073D02).`n`n" +
        "Choose Yes to let Windows close processes associated with the official Codex package, temporarily stop its sandbox service, and retry. " +
        "Finish active tasks and save your work before choosing Yes. Choose No to skip the update.",
        'Codex Desktop is in use', [Windows.Forms.MessageBoxButtons]::YesNo,
        [Windows.Forms.MessageBoxIcon]::Warning, [Windows.Forms.MessageBoxDefaultButton]::Button2
    ) -eq [Windows.Forms.DialogResult]::Yes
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
                $null = [Windows.Forms.MessageBox]::Show(
                    "Windows could not restart the Codex sandbox service.`n`n$($_.Exception.Message)",
                    'Codex sandbox service', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Warning)
            }
        }
    }
}

try {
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
        if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ine $Sha256) {
            throw 'The downloaded package does not match the SHA-256 from Microsoft.'
        }
        $stream.Position = 0
        $zip = [IO.Compression.ZipArchive]::new($stream, 'Read', $true)
        try {
            $manifest = $zip.GetEntry('AppxManifest.xml')
            $reader = [IO.StreamReader]::new($manifest.Open())
            try { $identity = ([xml]$reader.ReadToEnd()).Package.Identity }
            finally { $reader.Dispose() }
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
    Add-Type -AssemblyName System.Windows.Forms
    $null = [Windows.Forms.MessageBox]::Show(
        $_.Exception.Message, 'Codex Desktop update failed',
        [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Error)
    exit 1
}
