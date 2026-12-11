# PhotoFrame Sync 2.0 — одна проверка запуска Windows

Нужны Windows x64 и уже установленный Microsoft Edge WebView2 Runtime. Проверка не подключает рабочую медиатеку и не изменяет системные настройки. Закройте другие экземпляры PhotoFrame.

1. Откройте **обычный Windows PowerShell с рабочего стола**, не от администратора и не из Harness. Укажите путь к полученному ZIP, сравните результат `Get-FileHash -LiteralPath $zip -Algorithm SHA256` с SHA-256 из сообщения поставки. При несовпадении не распаковывайте и не запускайте.
2. Распакуйте ZIP штатным Проводником в **новую папку внутри `%LOCALAPPDATA%` вне рабочей области Harness**. Не используйте распакованный EXE из рабочей области, не снимайте блокировку файлов и не меняйте политику выполнения.
3. Откройте и прочтите `Verify-Desktop-Launch.ps1`, затем из каталога распаковки выполните (подставьте реальные значения). Скрипт проверит SHA-256 и отдельно распакованный EXE, применит подтверждённый вами `icacls <извлечённый EXE> /setintegritylevel M` только к одноразовой копии проверки, затем проверит её Medium Integrity перед запуском. ZIP по формату не переносит Windows integrity label; это явная стадия после распаковки.

   ```powershell
   $zip = 'C:\путь\к\PhotoFrame_Sync_2.0_Startup_Hotfix_20261210.zip'
   $expected = 'SHA-256 ZIP из сообщения поставки'
   .\Verify-Desktop-Launch.ps1 -ArchivePath $zip -ExpectedZipSha256 $expected
   ```

   Скрипт создаёт отдельный каталог проверки, проверяет целостность и хеши, запускает EXE с пустым каталогом данных, новым профилем WebView2, без LAN, сохраняет stdout, stderr и журнал запуска. Если скрипт запрещён политикой, не меняйте её. Вместо него доступен описанный ниже ручной путь.
4. Сообщите, **видно ли содержимое окна** и **открываются и закрываются ли «Настройки»**. При сбое пришлите содержимое `startup.log` и `stderr.log`, если они созданы. Если журналов нет, пришлите код, время запуска и текст записи Windows о сбое, если он виден. Не отправляйте базы, фотографии, дампы памяти или профили.

## Ручной путь без запуска сценария

Используйте только новый каталог из шага 2. Откройте в нём новый, обычный Windows PowerShell, который после пробы можно закрыть. До запуска проверьте SHA-256 EXE по `startup-manifest.json`; отдельно выполните `whoami /groups` (ожидается `S-1-16-8192`) и `icacls .`. Если у папки явно указана Low Integrity или вывод метки неясен, остановитесь. Команда ниже назначает Medium только проверенной распакованной копии EXE, согласно подтверждённой рабочей процедуре. Не меняйте ACL или системные параметры.

```powershell
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -LiteralPath .\startup-manifest.json | ConvertFrom-Json
if ($manifest.exeSha256 -ne (Get-FileHash -LiteralPath .\photoframe-sync.exe -Algorithm SHA256).Hash) { throw 'Хеш EXE не совпал' }
& "$env:SystemRoot\System32\icacls.exe" (Resolve-Path -LiteralPath .\photoframe-sync.exe).Path /setintegritylevel M
if ($LASTEXITCODE -ne 0) { throw 'Не удалось назначить Medium Integrity извлечённой копии.' }
icacls .\photoframe-sync.exe
$test = Join-Path (Get-Location).Path ('check-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $test | Out-Null
Get-ChildItem Env: | Where-Object Name -like 'WEBVIEW2_*' | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process')
}
$env:PFS_DATA_DIR = Join-Path $test 'data'
$env:PFS_STARTUP_LOG_DIR = Join-Path $test 'startup'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $test 'webview'
$env:PFS_LAN_ENABLED = '0'
Remove-Item Env:PFS_HEADLESS, Env:PFS_SOURCE_DIR -ErrorAction SilentlyContinue
$probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$probe.Start()
try { $env:PFS_PORT = [string]$probe.LocalEndpoint.Port } finally { $probe.Stop() }
$p = Start-Process -FilePath (Resolve-Path -LiteralPath .\photoframe-sync.exe).Path -WorkingDirectory $test -PassThru `
    -RedirectStandardOutput (Join-Path $test 'stdout.log') -RedirectStandardError (Join-Path $test 'stderr.log')
try { $null = $p.Handle } catch { Write-Warning 'Не удалось сохранить дескриптор процесса для чтения кода завершения.' }
Write-Host "Папка журналов проверки: $test"
```

Это один запуск. При успехе закройте тестовый экземпляр через «Выход» в области уведомлений. Не подключайте рабочий каталог до завершения проверки. Не используйте возможности запуска, обходящие действующие средства защиты.
