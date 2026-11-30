# Install or upgrade gjetr-relay in ~\.local\bin on Windows, with no
# administrator rights. In PowerShell:
#
#   irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex
#
# It finds the newest relay-v* release through the GitHub API (the repo's
# "latest" release is the Obsidian plugin's, so it is never used), downloads
# the binary for this architecture with checksums.txt, checks the SHA-256,
# and installs it as %USERPROFILE%\.local\bin\gjetr-relay.exe.
# $env:GJETR_RELAY_VERSION = '1.2.3' pins a version.
#
# Run it again to upgrade, then `gjetr-relay service install` restarts the
# service on the new binary. Windows will not overwrite a running program but
# lets it be renamed, so a running relay's binary is moved aside to
# gjetr-relay.exe.old first; service install removes it once that relay has
# stopped.
#
# Everything runs inside one script block, so nothing is left behind in the
# session that ran `iex`, and a failure stops with an error instead of closing
# that window.

& {
	$ErrorActionPreference = 'Stop'
	$ProgressPreference = 'SilentlyContinue' # Windows PowerShell's progress bar slows downloads tenfold
	try {
		[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
	} catch {}

	$repo = 'nytafar/obsidian-herdr'
	$apiUrl = if ($env:GJETR_RELAY_API_URL) { $env:GJETR_RELAY_API_URL } else { "https://api.github.com/repos/$repo/releases?per_page=100" }
	$downloadUrl = if ($env:GJETR_RELAY_DOWNLOAD_URL) { $env:GJETR_RELAY_DOWNLOAD_URL } else { "https://github.com/$repo/releases/download" }

	# The reason on stderr as one plain line, then stop: an error record
	# would wrap it to the window's width.
	function Fail([string]$message) {
		[Console]::Error.WriteLine("gjetr-relay install: $message")
		throw 'gjetr-relay install failed'
	}

	$onWindows = ($PSVersionTable.PSEdition -ne 'Core') -or $IsWindows
	if (-not $onWindows -and -not $env:GJETR_RELAY_INSTALL_TEST) {
		Fail 'this installer is for Windows; on Linux and macOS use install.sh'
	}

	# The OS's architecture, not this PowerShell's: a 32-bit PowerShell on
	# 64-bit Windows says x86 and keeps the real one in PROCESSOR_ARCHITEW6432.
	$machine = $env:GJETR_RELAY_ARCH
	if (-not $machine) { $machine = $env:PROCESSOR_ARCHITEW6432 }
	if (-not $machine) { $machine = $env:PROCESSOR_ARCHITECTURE }
	$arch = switch (("$machine").ToUpperInvariant()) {
		'AMD64' { 'amd64' }
		'X64' { 'amd64' }
		'ARM64' { 'arm64' }
		default { $null }
	}
	if (-not $arch) { Fail "unsupported architecture: $machine (amd64 and arm64 only)" }
	$asset = "gjetr-relay-windows-$arch.exe"
	if ($env:GJETR_RELAY_PRINT_ASSET) {
		Write-Output $asset
		return
	}

	if ($env:GJETR_RELAY_VERSION) {
		$v = $env:GJETR_RELAY_VERSION -replace '^relay-', '' -replace '^v', ''
		if ($v -notmatch '^[0-9A-Za-z.+-]+$') { Fail "GJETR_RELAY_VERSION is not a version: $($env:GJETR_RELAY_VERSION)" }
		$tag = "relay-v$v"
	} else {
		# The API lists releases newest first.
		$releases = Invoke-RestMethod -UseBasicParsing -Uri $apiUrl
		$tag = $releases | ForEach-Object { $_.tag_name } | Where-Object { $_ -like 'relay-v*' } | Select-Object -First 1
		if (-not $tag) { Fail "no relay-v* release found at $apiUrl" }
	}

	Write-Output "Installing gjetr-relay $($tag -replace '^relay-v', '') ($asset)"
	$tmp = Join-Path ([IO.Path]::GetTempPath()) ('gjetr-relay-' + [Guid]::NewGuid().ToString('N'))
	New-Item -ItemType Directory -Path $tmp | Out-Null
	try {
		$file = Join-Path $tmp $asset
		$sums = Join-Path $tmp 'checksums.txt'
		try {
			Invoke-WebRequest -UseBasicParsing -Uri "$downloadUrl/$tag/$asset" -OutFile $file
			Invoke-WebRequest -UseBasicParsing -Uri "$downloadUrl/$tag/checksums.txt" -OutFile $sums
		} catch {
			Fail "download failed: $($_.Exception.Message)"
		}

		$want = $null
		foreach ($line in Get-Content -LiteralPath $sums) {
			$fields = -split $line
			if ($fields.Count -ge 2 -and ($fields[1] -eq $asset -or $fields[1] -eq "*$asset")) { $want = $fields[0] }
		}
		if (-not $want) { Fail "$asset is not listed in checksums.txt" }
		$got = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
		if ($got -ne $want) { Fail "SHA-256 mismatch for ${asset}: expected $want, got $($got.ToLowerInvariant())" }

		$binDir = Join-Path (Join-Path $env:USERPROFILE '.local') 'bin'
		New-Item -ItemType Directory -Force -Path $binDir | Out-Null
		$target = Join-Path $binDir 'gjetr-relay.exe'
		$new = Join-Path $binDir '.gjetr-relay.new.exe'
		Copy-Item -LiteralPath $file -Destination $new -Force
		if (Test-Path -LiteralPath $target) {
			# A running relay keeps its binary open: rename it out of the way.
			$old = "$target.old"
			if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
			if (Test-Path -LiteralPath $old) {
				# Still running from an earlier update that was never restarted.
				$old = "$target.old-" + [Guid]::NewGuid().ToString('N').Substring(0, 8)
			}
			Move-Item -LiteralPath $target -Destination $old -Force
		}
		Move-Item -LiteralPath $new -Destination $target -Force
	} finally {
		Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
	}

	Write-Output "Installed $target"
	$path = @([Environment]::GetEnvironmentVariable('Path', 'User'), [Environment]::GetEnvironmentVariable('Path', 'Machine'), $env:Path) -join ';'
	$onPath = $path.Split(';') | Where-Object { $_ -and ($_.TrimEnd('\') -eq $binDir.TrimEnd('\')) }
	if (-not $onPath) { Write-Output "Note: $binDir is not on your PATH; use the full path above." }
	Write-Output "Next: & '$target' service install"
}
