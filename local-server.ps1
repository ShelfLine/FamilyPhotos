# Zero-install local gallery server for Windows (PowerShell 5.1+, no Node.js required)
# Serves index.html, ./photos, ./vendor, ./models, and /api/photos?folderId=...

param(
    [int]$Port = 3000,
    [switch]$OpenBrowser
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Web
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$rootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$photosDir = Join-Path $rootDir "photos"

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".jpg"  = "image/jpeg"
    ".jpeg" = "image/jpeg"
    ".png"  = "image/png"
    ".webp" = "image/webp"
    ".gif"  = "image/gif"
    ".avif" = "image/avif"
    ".bmp"  = "image/bmp"
    ".svg"  = "image/svg+xml"
    ".bin"  = "application/octet-stream"
}

$imageExts = @(".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp", ".svg")

function To-Slug([string]$name) {
    $s = ($name.ToLowerInvariant() -replace "[^a-z0-9]+", "-").Trim("-")
    if ([string]::IsNullOrWhiteSpace($s)) { return "album" }
    return $s
}

function Decode-Html([string]$str) {
    return [System.Net.WebUtility]::HtmlDecode($str)
}

function Send-Json($res, [int]$statusCode, $obj) {
    $res.StatusCode = $statusCode
    $res.ContentType = "application/json; charset=utf-8"
    $res.Headers["Access-Control-Allow-Origin"] = "*"
    $json = $obj | ConvertTo-Json -Depth 7
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
    $res.Close()
}

function Send-Text($res, [int]$statusCode, [string]$msg) {
    $res.StatusCode = $statusCode
    $res.ContentType = "text/plain; charset=utf-8"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($msg)
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
    $res.Close()
}

function Get-OfflineManifestAlbums {
    if (-not (Test-Path $photosDir)) { return @() }
    $albumMap = @{}
    $order = New-Object System.Collections.Generic.List[string]

    $files = Get-ChildItem -Path $photosDir -Recurse -File | Where-Object {
        $imageExts -contains $_.Extension.ToLowerInvariant()
    } | Sort-Object FullName

    foreach ($file in $files) {
        $rel = $file.FullName.Substring($photosDir.Length).TrimStart("\", "/")
        $parts = $rel -split "[\\/]"
        $albumTitle = if ($parts.Length -gt 1) { $parts[0] } else { "General" }
        $albumId = To-Slug $albumTitle
        if (-not $albumMap.ContainsKey($albumId)) {
            $albumMap[$albumId] = @{ id = $albumId; title = $albumTitle; photos = (New-Object System.Collections.Generic.List[object]) }
            $order.Add($albumId)
        }
        $encoded = (($rel -split "[\\/]") | ForEach-Object { [System.Uri]::EscapeDataString($_) }) -join "/"
        $relUrl = "/photos/$encoded"
        $albumMap[$albumId].photos.Add([ordered]@{
            id          = "$albumId/$($file.Name)"
            name        = $file.Name
            albumId     = $albumId
            album       = $albumTitle
            thumbUrl    = $relUrl
            fullUrl     = $relUrl
            downloadUrl = $relUrl
            date        = $file.LastWriteTimeUtc.ToString("o")
            size        = $file.Length
        })
    }

    $result = New-Object System.Collections.Generic.List[object]
    foreach ($id in $order) {
        $a = $albumMap[$id]
        $result.Add([ordered]@{
            id     = $a.id
            title  = $a.title
            count  = $a.photos.Count
            photos = $a.photos
        })
    }
    return ,$result
}

function Get-PublicDriveFolderPhotos([string]$folderId, [string]$albumTitle, [string]$apiKey) {
    $albumId = To-Slug $albumTitle
    $photos = New-Object System.Collections.Generic.List[object]
    $seen = New-Object System.Collections.Generic.HashSet[string]

    if (-not [string]::IsNullOrWhiteSpace($apiKey)) {
        $pageToken = ""
        do {
            $q = [System.Uri]::EscapeDataString("'$folderId' in parents and mimeType contains 'image/' and trashed = false")
            $uri = "https://www.googleapis.com/drive/v3/files?key=$([System.Uri]::EscapeDataString($apiKey))&q=$q&fields=nextPageToken,files(id,name,createdTime,modifiedTime,size)&orderBy=name&pageSize=1000"
            if ($pageToken) { $uri += "&pageToken=$([System.Uri]::EscapeDataString($pageToken))" }
            $resp = Invoke-RestMethod -Uri $uri -UseBasicParsing -TimeoutSec 15
            foreach ($f in $resp.files) {
                $photos.Add([ordered]@{
                    id          = "gdrive:$($f.id)"
                    name        = $f.name
                    albumId     = $albumId
                    album       = $albumTitle
                    isDrive     = $true
                    thumbUrl    = "https://drive.google.com/thumbnail?id=$($f.id)&sz=w480"
                    fullUrl     = "https://drive.google.com/thumbnail?id=$($f.id)&sz=w1920"
                    downloadUrl = "https://drive.google.com/uc?export=download&id=$($f.id)"
                    date        = if ($f.modifiedTime) { $f.modifiedTime } else { $f.createdTime }
                    size        = [int64]($f.size)
                })
            }
            $pageToken = $resp.nextPageToken
        } while ($pageToken)
        return ,$photos
    }

    $url = "https://drive.google.com/embeddedfolderview?id=$([System.Uri]::EscapeDataString($folderId))#list"
    $web = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 15 -Headers @{
        "User-Agent" = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    }
    $html = $web.Content

    $entryMatches = [regex]::Matches($html, 'id="entry-([a-zA-Z0-9_-]{15,})"[\s\S]*?<div class="flip-entry-title">([^<]+)</div>')
    foreach ($m in $entryMatches) {
        $fileId = $m.Groups[1].Value
        $name = (Decode-Html $m.Groups[2].Value).Trim()
        if ($seen.Contains($fileId)) { continue }
        $ext = [System.IO.Path]::GetExtension($name).ToLowerInvariant()
        if ($ext -and ($imageExts -notcontains $ext)) { continue }
        $seen.Add($fileId) | Out-Null
        $photos.Add([ordered]@{
            id          = "gdrive:$fileId"
            name        = $name
            albumId     = $albumId
            album       = $albumTitle
            isDrive     = $true
            thumbUrl    = "https://drive.google.com/thumbnail?id=$fileId&sz=w480"
            fullUrl     = "https://drive.google.com/thumbnail?id=$fileId&sz=w1920"
            downloadUrl = "https://drive.google.com/uc?export=download&id=$fileId"
            date        = ""
            size        = 0
        })
    }

    if ($photos.Count -eq 0) {
        $linkMatches = [regex]::Matches($html, '/file/d/([a-zA-Z0-9_-]{20,})/')
        $idx = 1
        foreach ($m in $linkMatches) {
            $fileId = $m.Groups[1].Value
            if ($seen.Contains($fileId)) { continue }
            $seen.Add($fileId) | Out-Null
            $photos.Add([ordered]@{
                id          = "gdrive:$fileId"
                name        = "Drive Photo $idx"
                albumId     = $albumId
                album       = $albumTitle
                isDrive     = $true
                thumbUrl    = "https://drive.google.com/thumbnail?id=$fileId&sz=w480"
                fullUrl     = "https://drive.google.com/thumbnail?id=$fileId&sz=w1920"
                downloadUrl = "https://drive.google.com/uc?export=download&id=$fileId"
                date        = ""
                size        = 0
            })
            $idx++
        }
    }

    return ,$photos
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Family Studio server running at http://localhost:$Port/"
Write-Host "Press Ctrl+C to stop."
if ($OpenBrowser) {
    Start-Process "http://localhost:$Port/"
}

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response

        try {
            $reqPath = $req.Url.AbsolutePath

            if ($req.HttpMethod -eq "OPTIONS") {
                $res.StatusCode = 204
                $res.Headers["Access-Control-Allow-Origin"] = "*"
                $res.Headers["Access-Control-Allow-Methods"] = "GET, OPTIONS"
                $res.Close()
                continue
            }

            if ($reqPath -eq "/api/photos") {
                $qs = [System.Web.HttpUtility]::ParseQueryString($req.Url.Query)
                $folderId = $qs["folderId"]
                if ($folderId) {
                    $cleanId = $folderId -replace "[^a-zA-Z0-9_-]", ""
                    if (-not $cleanId) {
                        Send-Json $res 400 ([ordered]@{ error = "Invalid Google Drive folderId" })
                        continue
                    }
                    $title = if ($qs["title"]) { $qs["title"].Trim() } else { "Google Drive Folder" }
                    $key = if ($qs["key"]) { $qs["key"].Trim() } else { "" }
                    $drivePhotos = Get-PublicDriveFolderPhotos $cleanId $title $key
                    Send-Json $res 200 ([ordered]@{
                        mode     = "gdrive"
                        folderId = $cleanId
                        albumId  = (To-Slug $title)
                        title    = $title
                        count    = $drivePhotos.Count
                        photos   = $drivePhotos
                    })
                    continue
                }

                $configPath = Join-Path $rootDir "albums.config.json"
                if (Test-Path $configPath -PathType Leaf) {
                    try {
                        $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
                        $cfgAlbums = @()
                        if ($cfg.gdrive -and $cfg.gdrive.albums) {
                            $cfgAlbums = @($cfg.gdrive.albums | Where-Object {
                                $_.folderId -and (-not ($_.folderId.ToString().StartsWith("YOUR_GOOGLE_DRIVE_FOLDER_ID")))
                            })
                        }
                        if ($cfgAlbums.Count -gt 0) {
                            $manifestAlbums = New-Object System.Collections.Generic.List[object]
                            $allDrivePhotos = New-Object System.Collections.Generic.List[object]
                            foreach ($a in $cfgAlbums) {
                                $aTitle = if ($a.title) { $a.title.ToString() } else { "Drive Album" }
                                $aId = if ($a.id) { $a.id.ToString() } else { To-Slug $aTitle }
                                $items = Get-PublicDriveFolderPhotos $a.folderId.ToString() $aTitle ""
                                foreach ($p in $items) {
                                    $p.albumId = $aId
                                    $allDrivePhotos.Add($p)
                                }
                                $manifestAlbums.Add([ordered]@{
                                    id     = $aId
                                    title  = $aTitle
                                    count  = $items.Count
                                    photos = $items
                                })
                            }
                            Send-Json $res 200 ([ordered]@{
                                mode           = "gdrive"
                                currentId      = "all"
                                count          = $allDrivePhotos.Count
                                manifestAlbums = $manifestAlbums
                            })
                            continue
                        }
                    } catch {}
                }

                $albums = Get-OfflineManifestAlbums
                $total = 0
                foreach ($a in $albums) { $total += $a.count }
                Send-Json $res 200 ([ordered]@{
                    mode           = "offline"
                    currentId      = "all"
                    count          = $total
                    manifestAlbums = $albums
                })
                continue
            }

            $target = if ($reqPath -eq "/") { "/index.html" } else { $reqPath }
            $allowedTop = @("/index.html", "/offline-manifest.js", "/photos-manifest.json", "/albums.config.json")
            $isAllowed = ($allowedTop -contains $target) -or $target.StartsWith("/photos/") -or $target.StartsWith("/vendor/") -or $target.StartsWith("/models/")
            if (-not $isAllowed) {
                Send-Text $res 404 "Not found"
                continue
            }

            $relClean = [System.Uri]::UnescapeDataString($target).TrimStart("/") -replace "/", "\"
            $fullPath = [System.IO.Path]::GetFullPath((Join-Path $rootDir $relClean))
            if (-not $fullPath.StartsWith($rootDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                Send-Text $res 403 "Forbidden"
                continue
            }
            if (-not (Test-Path $fullPath -PathType Leaf)) {
                Send-Text $res 404 "Not found"
                continue
            }

            $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
            $res.StatusCode = 200
            $res.ContentType = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            $res.ContentLength64 = $bytes.Length
            $res.OutputStream.Write($bytes, 0, $bytes.Length)
            $res.Close()
        } catch {
            try {
                Send-Json $res 500 ([ordered]@{ error = $_.Exception.Message })
            } catch {}
        }
    }
} finally {
    $listener.Stop()
    $listener.Close()
}
