param(
    [string]$Version = "1.0.0",
    [string]$WebView2Sdk = "C:\Users\Juans\AppData\Local\Programs\n8n-local\webview2-sdk"
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$compiler = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$webViewLib = Join-Path $WebView2Sdk "lib\net462"
$webViewCore = Join-Path $webViewLib "Microsoft.Web.WebView2.Core.dll"
$webViewForms = Join-Path $webViewLib "Microsoft.Web.WebView2.WinForms.dll"
$webViewLoader = Join-Path $WebView2Sdk "runtimes\win-x64\native\WebView2Loader.dll"
if (-not (Test-Path -LiteralPath $webViewLoader)) {
    $webViewLoader = Join-Path $WebView2Sdk "build\native\x64\WebView2Loader.dll"
}
$required = @($compiler, $webViewCore, $webViewForms, $webViewLoader)
foreach ($path in $required) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Falta un componente de compilación: $path" }
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Usa una versión con formato X.Y.Z." }

$build = Join-Path $PSScriptRoot ".build"
$stage = Join-Path $build "web"
$bundle = Join-Path $build "napoles_bundle.zip"
$dist = Join-Path $root "dist"
New-Item -ItemType Directory -Force -Path $build, $dist | Out-Null
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$files = @("admin.html", "app.js", "index.html", "local-store.js", "local-import.js",
    "local-pos.js", "local-report.js", "manifest.webmanifest", "menu-cards.css",
    "menu-cards.js", "pwa-icon.svg", "sales-shift.js", "style.css", "tienda-napoles.ico")
foreach ($file in $files) { Copy-Item -LiteralPath (Join-Path $root $file) -Destination $stage }
foreach ($directory in @("images", "sound", "vendor")) {
    Copy-Item -LiteralPath (Join-Path $root $directory) -Destination $stage -Recurse
}
Copy-Item -LiteralPath $webViewLoader -Destination (Join-Path $stage "WebView2Loader.dll")
Copy-Item -LiteralPath $webViewCore -Destination (Join-Path $stage "Microsoft.Web.WebView2.Core.dll")
Copy-Item -LiteralPath $webViewForms -Destination (Join-Path $stage "Microsoft.Web.WebView2.WinForms.dll")
if (Test-Path -LiteralPath $bundle) { Remove-Item -LiteralPath $bundle -Force }
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $bundle -CompressionLevel Optimal

$output = Join-Path $dist "Tienda-Napoles-Local-Setup-$Version.exe"
$source = @(
    (Join-Path $PSScriptRoot "..\desktop\TiendaNapolesLocal.cs"),
    (Join-Path $PSScriptRoot "..\cash-drawer-printer.cs"),
    (Join-Path $PSScriptRoot "..\offline-login-vault.cs")
)
$references = @(
    "System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll",
    "System.IO.Compression.dll", "System.IO.Compression.FileSystem.dll",
    "System.Web.Extensions.dll", "Microsoft.CSharp.dll",
    $webViewCore,
    $webViewForms
)
$manifest = Join-Path $PSScriptRoot "..\desktop\TiendaNapolesLocal.manifest"
if (-not (Test-Path -LiteralPath $manifest)) { throw "Falta el manifiesto de Windows: $manifest" }
$arguments = @("/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/debug-",
    "/win32icon:$root\tienda-napoles.ico", "/win32manifest:$manifest",
    "/out:$output", "/resource:$bundle,napoles_bundle.zip")
foreach ($reference in $references) { $arguments += "/reference:$reference" }
$arguments += $source
& $compiler @arguments
if ($LASTEXITCODE -ne 0) { throw "La compilación del instalador falló con código $LASTEXITCODE." }

$hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -LiteralPath (Join-Path $dist "SHA256SUMS.txt") -Encoding utf8 -Value "$hash  $(Split-Path -Leaf $output)"
Write-Output "Instalador: $output"
Write-Output "SHA-256: $hash"
