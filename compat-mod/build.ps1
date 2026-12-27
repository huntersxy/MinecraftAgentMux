$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
# Keep every Gradle cache / wrapper distribution inside this project (no global ~/.gradle pollution).
$env:GRADLE_USER_HOME = Join-Path $root '.gradle-home'
& (Join-Path $root 'gradlew.bat') @args
exit $LASTEXITCODE
