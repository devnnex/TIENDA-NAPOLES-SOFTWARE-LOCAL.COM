# Tienda Nápoles Local

Aplicación nativa de Windows para operar el POS con datos locales. El catálogo,
cuentas, abonos, ventas, inventario, movimientos y turnos se guardan en
IndexedDB y se respaldan en un historial de escritura protegida en el perfil de
Windows. Desinstalar el programa conserva esa carpeta de datos.

Los usuarios y el inicio de sesión siguen usando el servicio actual. La primera
instalación necesita conexión para iniciar sesión y copiar el catálogo, las
cuentas abiertas, el inventario, los movimientos, las ventas y los turnos. Las
solicitudes nuevas de clientes siguen llegando al sistema actual; sus consumos
se capturan para la operación local. Los controles de marca también siguen
actualizándose allí. La operación local no sincroniza ventas, existencias ni
movimientos con Supabase ni con Apps Script.

El ejecutable abre una ventana WebView2 nativa y no inicia un servidor local.
Windows debe tener instalado Microsoft Edge WebView2 Runtime. El primer acceso
sin conexión funciona después de inscribir el usuario al iniciar sesión con
internet en ese equipo. Cada computador mantiene sus propios datos locales.

## Compilar

En Windows con .NET Framework 4.x, el compilador de .NET Framework y el SDK de
WebView2, ejecuta:

```powershell
./packaging/build-installer.ps1 -Version 1.0.0 -WebView2Sdk "C:\ruta\al\webview2-sdk"
```

El instalador y su suma SHA-256 quedan en `dist/`. El instalador se distribuye
como un artefacto de una GitHub Release.
