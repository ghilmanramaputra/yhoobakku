@echo off
rem Copies a shortcut to StartHidden.vbs into the Windows Startup folder,
rem so the watcher runs automatically every time you log in.
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%STARTUP%\Yhoobakku.lnk'); $s.TargetPath='wscript.exe'; $s.Arguments='\"%~dp0StartHidden.vbs\"'; $s.WorkingDirectory='%~dp0'; $s.Save()"
echo Selesai. Watcher akan jalan otomatis saat Windows login.
echo Untuk mematikan auto-start, hapus: %STARTUP%\Yhoobakku.lnk
pause
