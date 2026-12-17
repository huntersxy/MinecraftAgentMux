@echo off
setlocal
set "ROOT=%~dp0"
rem Keep every Gradle cache / wrapper distribution inside this project (no global ~/.gradle pollution).
set "GRADLE_USER_HOME=%ROOT%.gradle-home"
call "%ROOT%gradlew.bat" %*
exit /b %ERRORLEVEL%
