$ErrorActionPreference = 'Stop'
$minimum = [version]'22.19.0'
$version = '0.2.0'
$agree = $false
$dryRun = $false
$bundle = $null
for ($i = 0; $i -lt $args.Count; $i++) {
    switch ($args[$i]) {
        { $_ -in '--yes','-Yes' } { $agree = $true }
        { $_ -in '--dry-run','-DryRun' } { $dryRun = $true }
        { $_ -in '--bundle','-Bundle' } {
            $i++
            if ($i -ge $args.Count) { throw 'Missing bundle path.' }
            $bundle = [IO.Path]::GetFullPath($args[$i])
        }
        default { throw 'Usage: install.ps1 [-Yes] [-DryRun] [-Bundle <path>]' }
    }
}

$local = $env:LOCALAPPDATA
if (!$local) { $local = [Environment]::GetFolderPath('LocalApplicationData') }
$root = [IO.Path]::GetFullPath((Join-Path $local 'LearnUS-MCP'))
$architecture = $env:PROCESSOR_ARCHITEW6432
if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($architecture) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw 'Node downloads support x64 and arm64.' } }

function Test-Node([string]$NodePath) {
    if (!$NodePath -or !(Test-Path -LiteralPath $NodePath -PathType Leaf)) { return $false }
    $reported = & $NodePath --version 2>$null
    return $LASTEXITCODE -eq 0 -and $reported -match '^v(\d+\.\d+\.\d+)$' -and [version]$Matches[1] -ge $minimum
}

$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$source = 'system'
$owned = ''
if (!(Test-Node $node)) {
    $node = $null
    $source = 'bundled'
    foreach ($directory in @(Get-ChildItem -LiteralPath (Join-Path $root 'node') -Directory -Filter "node-v*-win-$arch" -ErrorAction SilentlyContinue)) {
        $candidate = Join-Path $directory.FullName 'node.exe'
        if (Test-Node $candidate) { $node = $candidate; $owned = $directory.Name; break }
    }
}
if ($dryRun) {
    $browser = $null
    foreach ($relative in @('Google\Chrome\Application\chrome.exe','Microsoft\Edge\Application\msedge.exe','Chromium\Application\chrome.exe')) {
        foreach ($folder in @($local,$env:ProgramFiles,${env:ProgramFiles(x86)})) {
            if ($folder -and (Test-Path -LiteralPath (Join-Path $folder $relative) -PathType Leaf)) { $browser = Join-Path $folder $relative; break }
        }
        if ($browser) { break }
    }
    if (!$node) { $node = 'download official LTS' }
    if (!$browser) { $browser = 'not detected; check Playwright cache' }
    Write-Output "Node: $source ($node)"
    Write-Output "Browser: $browser"
    Write-Output "Target: $root"
    exit 0
}

function Assert-StraightPath([string]$Location) {
    $item = Get-Item -LiteralPath $Location -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'INSTALL_PATH_REDIRECTED' }
}
function Download-File([string]$Url,[string]$Destination) {
    & curl.exe -fSsL --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 2 $Url -o "$Destination.part"
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -LiteralPath "$Destination.part" -Force -ErrorAction SilentlyContinue
        throw 'Download failed.'
    }
    Move-Item -LiteralPath "$Destination.part" -Destination $Destination
}
function Confirm-Download([string]$Item,[string]$Url) {
    $headers = & curl.exe -fsSIL --proto '=https' --proto-redir '=https' --max-time 8 $Url 2>$null
    $length = [regex]::Matches(($headers -join "`n"), '(?im)^content-length:[ \t]*(\d+)[ \t]*$')
    $size = if ($length.Count) { '{0:F1} MiB' -f ([long]$length[$length.Count-1].Groups[1].Value / 1MB) } else { 'unknown size' }
    Write-Host "$Item | $size | $Url"
    Write-Host "Installation directory: $root"
    if (!$agree) {
        if ([Console]::IsInputRedirected -or (Read-Host 'Download? [Y/n]') -notmatch '^(?:y|yes)?$') { throw 'Download declined.' }
    }
}
function Get-Checksum([string]$List,[string]$Name) {
    $line = Get-Content -LiteralPath $List | Where-Object { $_ -match ('^[a-fA-F0-9]{64}\s+' + [regex]::Escape($Name) + '$') } | Select-Object -First 1
    if (!$line) { throw 'Checksum entry missing.' }
    return ($line -split '\s+')[0].ToLowerInvariant()
}
function Confirm-Checksum([string]$File,[string]$Hash) {
    $stream = [IO.File]::OpenRead($File)
    $digest = [Security.Cryptography.SHA256]::Create()
    try {
        $actual = [BitConverter]::ToString($digest.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        $digest.Dispose()
        $stream.Dispose()
    }
    if ($actual -ne $Hash) { throw 'SHA-256 mismatch.' }
}
function Expand-VerifiedArchive([string]$File,[string]$Top,[string]$Directory) {
    $entries = & tar.exe -tf $File
    if ($LASTEXITCODE -ne 0 -or !$entries -or @($entries | Where-Object {
        ($_ -ne $Top -and !$_.StartsWith($Top + '/')) -or $_ -match '(^|/)\.\.($|/)' -or $_.Contains('\')
    }).Count) { throw 'Unexpected archive path.' }
    & tar.exe -xf $File -C $Directory
    if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed.' }
}

foreach ($target in @($root,(Join-Path $root 'app'),(Join-Path $root 'node'),(Join-Path $root 'bin'),(Join-Path $root 'manifest.json'))) { Assert-StraightPath $target }
$null = New-Item -ItemType Directory -Path $root -Force
$work = [IO.Path]::GetFullPath((Join-Path $root ('.install-' + [guid]::NewGuid())))
$null = New-Item -ItemType Directory -Path $work
$newPaths = @()
$handedOff = $false
$locked = $false
$installLock = Join-Path $root '.install.lock'
$newNode = $false
try {
    $null = New-Item -ItemType Directory -Path $installLock
    $locked = $true
    if (!$node) {
        $latest = 'https://nodejs.org/dist/latest-v' + $minimum.Major + '.x'
        $list = Join-Path $work 'node-shas'
        Download-File "$latest/SHASUMS256.txt" $list
        $asset = (Get-Content -LiteralPath $list | ForEach-Object {
            if ($_ -match "^[a-fA-F0-9]{64}\s+(node-v\d+\.\d+\.\d+-win-$arch\.zip)$") { $Matches[1] }
        } | Select-Object -First 1)
        if (!$asset) { throw 'No official Node asset found.' }
        $owned = [IO.Path]::GetFileNameWithoutExtension($asset)
        $release = ($owned -split '-')[1]
        $url = "https://nodejs.org/dist/$release/$asset"
        Confirm-Download 'Node.js LTS' $url
        Download-File "https://nodejs.org/dist/$release/SHASUMS256.txt" (Join-Path $work 'node-pinned-shas')
        $archive = Join-Path $work $asset
        Download-File $url $archive
        Confirm-Checksum $archive (Get-Checksum (Join-Path $work 'node-pinned-shas') $asset)
        Expand-VerifiedArchive $archive $owned $work
        if (!(Test-Node (Join-Path (Join-Path $work $owned) 'node.exe'))) { throw 'Downloaded Node is below the required version.' }
        $nodeParent = Join-Path $root 'node'
        $null = New-Item -ItemType Directory -Path $nodeParent -Force
        $destination = Join-Path $nodeParent $owned
        if (Test-Path -LiteralPath $destination) { throw 'Bundled Node path already exists but could not be reused.' }
        Move-Item -LiteralPath (Join-Path $work $owned) -Destination $destination
        $newPaths += [IO.Path]::GetFullPath($destination)
        $newNode = $true
        $node = Join-Path $destination 'node.exe'
    }
    $app = Join-Path $root 'app'
    $bootstrap = Join-Path $app 'dist\bootstrap.js'
    if ((Test-Path -LiteralPath $bootstrap -PathType Leaf) -and !(Test-Path -LiteralPath (Join-Path $root 'manifest.json') -PathType Leaf)) {
        throw 'The existing application does not have an installation manifest.'
    }
    if (!(Test-Path -LiteralPath $bootstrap -PathType Leaf)) {
        if (Test-Path -LiteralPath $app) { throw 'The application directory is already occupied.' }
        $asset = "learnus-mcp-$version.tgz"
        if (!$bundle) {
            $base = "https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v$version"
            Confirm-Download 'LearnUs MCP bundle' "$base/$asset"
            $checksums = Join-Path $work 'SHA256SUMS'
            Download-File "$base/SHA256SUMS" $checksums
            $bundle = Join-Path $work $asset
            Download-File "$base/$asset" $bundle
        } else {
            $asset = [IO.Path]::GetFileName($bundle)
            $checksums = Join-Path (Split-Path -Parent $bundle) 'SHA256SUMS'
        }
        Confirm-Checksum $bundle (Get-Checksum $checksums $asset)
        Expand-VerifiedArchive $bundle 'package' $work
        if (!(Test-Path -LiteralPath (Join-Path $work 'package\dist\bootstrap.js') -PathType Leaf)) { throw 'Bundle has no installer entry point.' }
        Move-Item -LiteralPath (Join-Path $work 'package') -Destination $app
        $newPaths += [IO.Path]::GetFullPath($app)
    }
    if (!$newNode) { $owned = '-' }
    $handedOff = $true
    if ($agree) { & $node $bootstrap $source $owned --yes } else { & $node $bootstrap $source $owned }
    if ($LASTEXITCODE -ne 0) { throw 'LearnUs setup or registration failed.' }
} catch {
    Write-Error -ErrorAction Continue $_.Exception.Message
    Write-Host 'Manual: https://nodejs.org/en/download and https://playwright.dev/docs/browsers'
    Write-Host 'From a source checkout: npm i; npx learnus-mcp setup; npx learnus-mcp install --all'
    exit 1
} finally {
    if ($locked) { [IO.Directory]::Delete($installLock) }
    if (!$handedOff) {
        foreach ($target in $newPaths) {
            if ($target.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
                Assert-StraightPath $target
                Remove-Item -LiteralPath $target -Recurse -Force
            }
        }
    }
    if ($work.StartsWith($root + [IO.Path]::DirectorySeparatorChar + '.install-', [StringComparison]::OrdinalIgnoreCase)) {
        Assert-StraightPath $work
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
