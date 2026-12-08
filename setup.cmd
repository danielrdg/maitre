@echo off
rem One-step setup on Windows: builds maitre, then runs "maitre setup" with these arguments
rem (--roots <a,b>, --no-service, --plugin, --no-plugin, --yes, --dry-run, --uninstall).
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo setup: maitre needs Node.js 20 or newer; node was not found on PATH 1>&2
  exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)"
if errorlevel 1 (
  echo setup: maitre needs Node.js 20 or newer 1>&2
  exit /b 1
)
rem A pass verifier must not install anything; "maitre setup" refuses too, this only stops before the build.
if not defined MAITRE_VERIFY_RUN goto build
echo " %* " | findstr /c:" --dry-run " >nul
if errorlevel 1 (
  echo setup: does not run inside a verifier run ^(MAITRE_VERIFY_RUN is set^); use --dry-run 1>&2
  exit /b 1
)
:build
pushd "%~dp0"
if exist node_modules goto compile
call npm ci
if errorlevel 1 goto fail
:compile
call npm run build
if errorlevel 1 goto fail
popd
node "%~dp0bin\maitre" setup %*
exit /b %errorlevel%
:fail
popd
exit /b 1
