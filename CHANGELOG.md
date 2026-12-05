# Cambios

## [0.5.0] - 2026-12-05
### Añadido
- **Install MicroPython…** (paleta y menú de la placa): lee el chip de una ESP32 con esptool (se instala solo la primera vez), ofrece el firmware de micropython.org que le corresponde (y las otras variantes del chip) y, tras confirmar, borra la placa y lo graba, con el avance en una notificación. Los archivos que tenía se copian a `.mpy-workbench/backups/` y se devuelven. Mientras se graba, ninguna otra acción toma el puerto. Usa el mismo código que el plugin de Claude Code (va dentro de la extensión). Raspberry Pi Pico: todavía no.
- **La vista Files dice qué lado cambió**: además de ↑ (cambió aquí: la placa tiene la versión vieja), marca ↓ cambió en la placa (esta copia es la vieja), ≠ cambió en los dos lados, y archivos borrados en la placa o aquí desde la última sincronización. Los menús ofrecen subir o bajar según el caso.
- **Registro compartido con el plugin de Claude**: lo que tenían la placa y el proyecto la última vez que coincidían se guarda en `.mpy-workbench/synced.json` (antes, solo los hashes en el estado del workspace). Lo que sube la extensión cuenta para Claude y al revés.
- **Un registro por placa**: cada placa se reconoce por su `machine.unique_id()` (se lee junto con sus archivos, sin costo extra). Si conectas otra placa, sus archivos se comparan con lo que se le subió a ella, no a la primera. Bajar un archivo de la placa también cuenta como sincronizarlo.
- **Juntar cambios hechos en los dos lados**: al sincronizar se guarda una copia de cada archivo en `.mpy-workbench/base/` (solo las que el registro usa; `synced.json` y `base/` quedan en `.mpy-workbench/.gitignore`). En un archivo marcado ≠, **Merge Board and Local Changes** abre el editor de fusión de VS Code con la versión de la placa, la de aquí y la de la última sincronización; el resultado se guarda en el archivo local.
- **Archivos que escribe tu programa en la placa**: al conectar, los archivos que solo están en la placa y nunca se sincronizaron se avisan una vez, con **Download** o **Keep Only on Board** (los agrega a `.mpy-workbench/.mpyignore`). Los archivos ignorados que solo están en la placa ya no se esconden: salen en gris y se pueden bajar.
### Cambiado
- **Leer la placa es más rápido**: solo se calcula el hash de un archivo de la placa cuando su tamaño no basta para saber su estado (mismo tamaño que el local y distinto al de la última sincronización). Abrir un archivo en la flash de una ESP32-S3 cuesta ~25 ms. Un cambio hecho en la placa que deja el archivo del mismo tamaño no se ve hasta que el archivo se lee.

## [0.4.5] - 2026-12-04
### Añadido
- **El enlace con la placa se comparte con el plugin de Claude Code**: mientras VS Code tiene el puerto, el enlace también escucha en 127.0.0.1 (con una clave al azar en `~/.mpy-workbench/links/`, que solo tu usuario puede leer). El plugin manda por ahí sus operaciones en lugar de fallar con "port in use", y lo que corre se ve en la terminal MPY Board. Ya no hace falta "Release Serial Port" para usar Claude.
- README: sección sobre el plugin de Claude Code. Badges de vsmarketplacebadges.dev.

## [0.4.4] - 2026-12-04
### Cambiado
- README: sin la tabla de comparación; "Get started" son 5 pasos cortos que terminan en prender el auto-sync, para que cada guardado actualice la placa solo.

## [0.4.3] - 2026-12-04
### Cambiado
- La ficha del Marketplace, el README, la guía y el recorrido de inicio hablan de **▶ Run file** y **■ Stop** (los botones de arriba del editor) en lugar de F5 y Cmd+F2; los atajos quedan mencionados como opción.
- La descripción del Marketplace empieza por lo que hace y para qué placas ("Run, sync & REPL on ESP32/Pico…"), que es lo que se alcanza a ver en la lista de extensiones de VS Code.

## [0.4.2] - 2026-12-04
### Cambiado
- **Botones de la placa arriba del editor**: con un puerto elegido, los archivos Python tienen en la barra de título del editor Run file (▶ verde, para no confundirlo con el ▶ de la extensión de Python, que corre el archivo en la computadora), Open REPL, Soft Reset e Interrupt, los mismos de Board Actions. Mientras corre un programa, ▶ cambia a ■ rojo (Stop).
- **Un solo indicador de la placa en la barra de estado**: en lugar de "MPY: AutoSync ON/OFF" y "MPY: Cancel", un elemento muestra el puerto (`usbmodem101`), qué hace la placa (`▶ running`, `REPL`, un ícono girando mientras hay una operación) y los dos puntos del auto-sync (o un ícono tachado si está apagado). Sin puerto dice "MPY: Select board". Al darle clic abre un menú con Run file, Stop, Open REPL, Soft Reset, prender o apagar el auto-sync (o inicializar el proyecto), subir pendientes, cancelar tareas, elegir puerto, soltar el puerto, elegir Python y ver el log. "MPY: N pending" sigue aparte.
- **Vista Files más completa y sin Board Actions**: el título de Files tiene Refresh y Select port. El menú ☰ queda solo con lo de archivos: New file, New folder y Refresh. Open REPL, Soft Reset e Interrupt están arriba del editor y en el menú de la placa. **Sync utilities** sigue donde estaba; **Board Actions** queda oculta y se vuelve a mostrar con `mpyWorkbench.showActionViews`.
- **Ya no hay que inicializar la carpeta**: se quitaron "Initialize Workspace" y "De-initialize Workspace". Cualquier carpeta abierta funciona directo, y la extensión no escribe nada en tu proyecto. El auto-sync al guardar lo recuerda VS Code por carpeta (ya no `.mpy-workbench/config.json`, que se sigue leyendo si existe) y está **apagado en cada carpeta hasta que lo prendas ahí** (el ajuste global `mpyWorkbench.autoSyncOnSave` solo aplica en carpetas que ya tienen `.mpy-workbench/`, como antes solo aplicaba en las inicializadas), así que abrir otro proyecto nunca sube nada a la placa. `.mpy-workbench/esp32sync.json` ya no se escribe: nada lo leía. `.mpyignore` se crea solo si corres **Edit .mpyignore** desde la paleta; si no existe, se usan las reglas de siempre (`.git`, `__pycache__`…). Para borrar la carpeta de versiones anteriores: **Remove .mpy-workbench Folder from This Project** en la paleta.
- **Filas de ayuda arriba de Files**: además de **Select port**, salen **Install mpremote** y **Choose Python** si no se encuentra mpremote y **Upload all files** si la placa está vacía.
- Los comandos internos "(View)" ya no aparecen en la paleta.

## [0.4.1] - 2026-12-04
### Añadido
- **Petición de reseña, una sola vez**: después de 10 subidas exitosas y al menos 3 días de uso, justo después de una subida que funcionó, un aviso pregunta si te está sirviendo y ofrece **Leave a Review** (abre la página de reseñas del Marketplace), **Later** (vuelve a preguntar una sola vez, 2 semanas después) o **Don't Ask Again**. Una ráfaga de subidas (Upload all, Save All) cuenta como una. Nunca sale mientras corre un programa, en modo desarrollo, ni en editores que no son VS Code (Cursor, VSCodium). Se guarda por usuario, no por proyecto.

### Cambiado
- La ficha del Marketplace y el README dicen lo que distingue a la extensión: trabajar en la placa como si fuera una carpeta local. Se agregaron palabras clave (esp32, micropython, pico, mpremote…) para aparecer en las búsquedas.

## [0.4.0] - 2026-12-04
### Corregido
- **Clear Device Files avisaba "1 failed" con archivos dentro de carpetas**, y Download all podía intentar bajar nombres que no existen: la lista de archivos de la placa se sacaba del dibujo de `mpremote fs tree`, y un archivo como `lib/util.py` salía como `└── util.py`. Ahora se lee la placa directamente, con rutas completas y tamaños, en una sola llamada.

### Añadido
- **Una conexión que se queda abierta**: la extensión mantiene abierto el puerto de la placa en un solo proceso en lugar de abrir `mpremote` para cada acción (abrir Python, abrir el puerto y reiniciar la placa costaba de 250 a 500 ms cada vez). En una ESP32-S3: ejecutar código en la placa tarda 0.01 s en lugar de 0.19 s, listar 0.14 s en lugar de 0.32 s, revisar 4 archivos 0.35 s en lugar de 0.51 s, y un escenario completo de subir, listar, renombrar y borrar 13.0 s en lugar de 21.2 s. La extensión ya no choca consigo misma por el puerto. Si otro programa necesita la placa, **MPY Workbench: Release Serial Port** la suelta. Se apaga con `mpyWorkbench.boardLink`.
- **Guardar reinicia el programa que está corriendo**: si guardas mientras corre un programa que iniciaste con Run file (con auto-sync encendido), se detiene, se sube lo que cambió y vuelve a correr solo. Del Ctrl+S a ver la versión nueva corriendo: 0.5 a 0.7 s (antes, Stop + guardar + F5: 1.4 a 1.6 s). Si el programa ya terminó o lo detuviste, guardar solo sube el archivo. Si guardas varias veces seguidas corre una sola vez, con la última versión, y si una subida falla no corre la versión vieja.
- **Una sola vista "Files"** en lugar de Board Files y Local Files: el árbol de tu proyecto y de la placa juntos, y cada archivo con una marca de cómo está respecto a la placa, como las de Git: `✓` igual, `↑` cambió aquí o falta subirlo, `≠` distinto en la placa, `↓` solo en la placa (en gris); los ignorados por `.mpyignore` salen tenues. Las carpetas toman el color de lo que tienen pendiente. Al pasar el mouse salen los botones que aplican (comparar con la placa lado a lado, subir, bajar, borrar de la placa). Las marcas se actualizan al guardar y al terminar cada subida. Leer la placa para las marcas tarda unos 0.3 s.
- **Revisión al conectarte**: al elegir el puerto (o con Refresh), la extensión compara tu proyecto con la placa. Con auto-sync, lo que guardaste mientras la placa no estaba se sube solo; lo demás se ofrece con un aviso y un botón ("Board connected: 1 file not on the board yet, 2 files different on the board. [Upload 1 file] [Show Files]"). Lo marcado como distinto nunca se toca solo. Si todo está al día, no dice nada. Lo subido se recuerda entre reinicios de VS Code, así que un archivo cambiado con VS Code cerrado sale como "cambió aquí" (↑) y no solo como "distinto" (≠).
- **Una sola terminal para correr y para el REPL**: la salida de Run file y el REPL van en la terminal **MPY Board**. Cuando el programa termina, falla o lo detienes con Ctrl-C, quedas en el REPL con sus variables, para revisarlas. Lo que escribes va al programa (`input()`) o al REPL; pegar varias líneas conserva la sangría; escribir sin nada corriendo abre el REPL. Con el REPL abierto se puede subir y sincronizar sin cerrarlo. Los tracebacks empiezan en tu archivo y nombran la línea (sin la línea `<stdin>` del código interno de la extensión).

## [0.3.9] - 2026-12-04
### Mejorado
- **Solo se manda lo que cambió en archivos grandes**: al guardar un archivo de 16 KB o más que la extensión ya subió en esta sesión, se manda solo la parte que cambió (si es menos del 20 % del archivo). La placa revisa que su copia sea la versión anterior; si alguien la cambió por fuera, se sube el archivo completo. El archivo se reemplaza solo cuando la nueva copia está completa y su hash coincide. En una ESP32-S3, cambiar una línea de un archivo de 32 KB tarda 1.5 s (comprimido completo: 2.3 s; antes: 4.6 s), y de uno de 100 KB 2.7 s (5.0 s; antes: 12.5 s). Si cambiaste varias partes del archivo entre un guardado y otro (hasta 50), manda solo esas partes: con 2 cambios lejanos en un archivo de 100 KB tarda 3.0 s en lugar de 4.4 s. Lo subido se recuerda también después de reiniciar VS Code, así que el primer guardado tampoco manda el archivo completo (100 KB: 2.2 a 2.8 s en lugar de 4.4 s).
- **Subidas comprimidas**: los archivos de texto de 4 KB o más se mandan comprimidos y la placa los descomprime con su módulo `deflate` (MicroPython 1.21 o más nuevo). En una ESP32-S3, un archivo de 32 KB tarda 2.0 s en lugar de 4.2 s, y uno de 100 KB 4.6 s en lugar de 11.9 s. Se aplica al guardar con auto-sync, en Upload all y en las demás subidas. La copia de la placa se reemplaza solo cuando terminó de descomprimirse y su hash coincide. Los archivos chicos, los que no se comprimen (imágenes, binarios) y las placas sin `deflate` se suben como antes.
- **Guardar y correr (F5) mucho más rápido**: el ciclo "cambio → corriendo en la placa" pasó de 6.8 s a 3.7 s en una ESP32-S3; lo que no es el programa bajó de 4.2 s a 1.3 s. Al guardar ya no se lista toda la placa antes de subir (costaba casi 1 s y crecía con el número de archivos) ni se crea la carpeta en cada subida (solo si falta). F5 ya no revisa la placa en un proceso aparte cuando el archivo se acaba de subir: el programa revisa el hash justo antes de correr y, si la copia de la placa no es la que guardaste, avisa en lugar de correr una versión vieja. F5 sobre un archivo sin guardar, con auto-sync, lo sube y lo corre en una sola llamada a mpremote.
- **Upload all y Download all mucho más rápidos**: antes abrían uno o dos procesos de mpremote por archivo y por carpeta, y Download all bajaba todo cada vez. Ahora crean todas las carpetas de una vez, comparan los archivos con la placa por su hash y solo copian los que cambiaron, varios por proceso. Medido en una ESP32-S3 con 13 archivos: subir un proyecto nuevo pasó de 12.8 s a 5.6 s; subir o bajar sin cambios, de 11 y 8 s a 1.5 s. Al terminar dice cuántos archivos se copiaron y cuántos ya estaban al día, y si alguno falla lo nombra en lugar de terminar como si nada.

- **Archivos binarios el doble de rápido**: imágenes, `.mpy` y otros binarios se mandan en base64 en lugar de con `fs cp`, que manda casi cada byte como 4 caracteres. En una ESP32-S3: 8 KB en 1.8 s (antes 2.8 s), 32 KB en 4.8 s (antes 9.0 s), 100 KB en 14.7 s (antes 26.7 s). Funciona también en placas sin el módulo `deflate`. Como las subidas comprimidas, la copia de la placa se reemplaza solo cuando está completa y su hash coincide.
- **Save All con auto-sync sube los archivos juntos**: los guardados que llegan a la vez se suben varios por proceso de mpremote en lugar de uno por uno. En una ESP32-S3, 5 archivos chicos tardan 2.5 s en lugar de 4.0 s. Si alguno va en una carpeta nueva, la crea antes en la misma tanda.
- **Avisos de auto-sync más claros**: si la subida falla, el aviso dice si la placa está ocupada, desconectada u otro error, en lugar de decir siempre "Board busy".

### Corregido
- **F5 daba por subido un archivo antes de subirlo**: al guardar y correr en una sola llamada, la extensión marcaba el archivo como subido antes de que la terminal lo copiara. Si la copia fallaba, F5 seguía negándose a correr hasta volver a guardar con cambios. Ahora el siguiente F5 revisa la placa y ofrece subirlo. Ese camino también actualiza el indicador de auto-sync.
- **New file subía el archivo dos veces** al guardarlo por primera vez con auto-sync encendido. Ahora lo sube una vez.
- Los archivos pendientes que se suben después de Stop o antes de Run file quedan anotados, así que el siguiente F5 no vuelve a revisar la placa.
- **Renombrar en Board Files no hacía nada**: usaba `mpremote fs mv`, que no existe; mpremote aceptaba la orden, terminaba sin error y el archivo seguía igual, aunque la extensión decía "Renamed". Ahora renombra con `os.rename` en la placa, funciona con archivos y carpetas, avisa si el archivo ya no existe y nunca sobrescribe un archivo que ya tenga el nuevo nombre.
- **Borrar una carpeta con contenido**: la extensión revisaba si era carpeta con `mpremote fs stat`, que tampoco existe, así que nunca usaba `rm -r` y dependía de un respaldo más lento. Ahora lo revisa con `os.stat` y borra la carpeta con todo su contenido de una vez.

## [0.3.8] - 2026-12-04
### Cambiado
- **README nuevo**: más claro y atractivo, con una guía de inicio en 4 pasos, tablas de atajos, del indicador de auto-sync, de ajustes y de problemas comunes, y las opciones avanzadas en secciones plegables. Los nombres de botones y comandos ahora coinciden con los de la extensión.

## [0.3.7] - 2026-12-04
### Añadido
- **Indicador de auto-sync (#41)**: la barra de estado muestra dos puntos junto a "MPY: AutoSync ON" que dicen si el último guardado llegó a la placa. Los dos huecos: todavía no se ha subido nada en esta sesión. Los dos llenos en amarillo: subiendo. Uno lleno: la subida funcionó, y el punto lleno cambia de lado en cada subida, así que cada Ctrl+S que llega a la placa se nota. Los dos llenos con fondo rojo: la subida falló (el archivo queda pendiente, como antes). Al pasar el mouse se ve qué archivo se subió y a qué hora, o el error. Con "Save All" espera a que terminen todas las subidas. Subir los archivos pendientes también actualiza el indicador.

## [0.3.6] - 2026-12-04
### Corregido
- **Elección del intérprete de Python**: la extensión podía usar un Python sin mpremote (por ejemplo, el de Homebrew) aunque hubiera otro con mpremote. Ahora prefiere uno que tenga mpremote y también busca en miniconda, anaconda, miniforge, pyenv y el entorno conda activo.
- **Aviso de mpremote**: salía dos veces y no decía qué Python se estaba usando. Ahora sale una sola vez, muestra la ruta del intérprete y ofrece los botones "Install mpremote" y "Choose Python".
- **Instalar mpremote**: si pip falla, se muestra el motivo real. Con un Python de Homebrew o del sistema (que no permiten `pip install`), se explica y se sugiere elegir otro.
- **Operaciones con el REPL abierto**: después de "Open REPL" desde Board Actions, la siguiente operación con la placa (subir, sincronizar…) fallaba con "failed to access … (it may be in use by another program)" porque no cerraba el REPL antes. Ahora siempre lo desconecta y lo vuelve a conectar en la misma terminal, y el log lo registra.
- **Run file corre siempre la copia de la placa**: comprobaba si el archivo estaba en la placa con `mpremote fs stat`, que no existe y siempre "funciona", así que intentaba `import` de archivos que no estaban (`ImportError`). Ahora lo comprueba de verdad. Si el archivo no está en la placa, o la copia de la placa es distinta de la local, pregunta antes de subirlo; nunca ejecuta el archivo local directamente. El archivo se ejecuta como `__main__` (ya no con `import`), así que los bloques `if __name__ == "__main__":` corren, un archivo llamado como un módulo del firmware (p. ej. `random.py`) ya no carga ese módulo, y nombres como `prueba-1.py` también funcionan. Los tracebacks siguen nombrando el archivo.
- **Run file con un programa corriendo**: fallaba porque el programa anterior ocupaba el puerto. Ahora, como en Thonny, detiene primero el programa lanzado con el "Run file" anterior y luego corre el nuevo.
- **Soft Reset con un programa corriendo**: fallaba con "failed to access … in use by another program". Ahora detiene primero el programa de "Run file" y reinicia con Ctrl-C + Ctrl-D. El respaldo usaba `mpremote reset`, que en realidad es un reinicio completo (`machine.reset()`); ahora usa `mpremote soft-reset`. Sin puerto seleccionado ahora avisa en lugar de no hacer nada.
- **Avisos de Stop, Soft Reset e Interrupt**: cada acción mostraba dos o tres avisos seguidos y, con un programa corriendo, Stop además decía "may not be responding properly" por una revisión previa que no podía abrir el puerto. Se quitó esa revisión y la confirmación sale una vez en la barra de estado; los errores siguen saliendo como aviso.
- **Subir a subcarpetas**: se usaba `mpremote fs mkdir -p`, que no existe, y cada subida dejaba una advertencia en el log. Ahora las carpetas que falten se crean en una sola llamada.
- **Proyecto sin inicializar**: "Upload all" y "Rebuild manifest" pedían correr otro comando y mostraban `**` literales. Ahora ofrecen inicializar el proyecto ahí mismo y continúan.
- **Operaciones con la placa en fila**: cada operación vaciaba la fila de espera, así que varias corrían a la vez y peleaban por el puerto (por ejemplo "Save All" con auto-sync: unas subidas fallaban y quedaban pendientes). Ahora esperan su turno; una operación colgada solo detiene la fila 60 s.
- **F5 con el archivo sin guardar y auto-sync**: guardar lanzaba una subida al mismo tiempo que Run file revisaba la placa. Ahora Run file guarda, sube y después corre, en orden.
- **Stop en Windows**: no detenía un programa lanzado con "Run file" porque su terminal ocupaba el puerto (en Windows es exclusivo). Ahora Stop detiene primero esa terminal.
- **Puerto al iniciar**: VS Code reescribía el ajuste global `mpyWorkbench.connect` en cada inicio y el atajo F5 quedaba activo un momento con el puerto anterior. Ahora solo lo cambia si guardaba un puerto y espera a que se escriba.

### Añadido
- **Guía "Get Started with MPY Workbench"**, con los pasos de la página de bienvenida de VS Code: instalar mpremote, conectar la placa, abrir la carpeta, inicializar, correr un archivo (F5 / ⌘F2), probar el REPL y manejar los archivos de la placa. Cada paso tiene su botón y se marca solo al cumplirse. VS Code la abre al instalar la extensión; después, con "MPY Workbench: Get Started".
- La vista de la placa se llama ahora **"Board Files"** (antes "Files") y dice en qué estado está: "Reading files from …", "No files on the board." o, si no se puede leer la placa, que revises que esté conectada y que no haya un programa corriendo. Antes una placa vacía y una placa inaccesible se veían igual.
- Los elementos de **Board Actions** muestran al pasar el mouse qué hacen y su atajo (F5, ⌘F2 / Ctrl+F2).
- **Menú ☰ en Board Files y Local Files** con las opciones de su menú contextual que no tienen ya un ícono en el encabezado.
- Board Actions y Sync Utilities ya no repiten sus acciones como íconos en el encabezado: están en la lista de cada sección. Las que actúan sobre un archivo usan el que esté seleccionado en la vista.
- Los comandos ahora usan la categoría "MPY Workbench": en la paleta siguen apareciendo como "MPY Workbench: …", pero en los menús se ven con su nombre corto ("Rename File/Folder" en lugar de "MPY Workbench: Rename File/Folder").
- Comando **"MPY Workbench: Select Python Interpreter"**: lista los Python encontrados, marca cuáles tienen mpremote y guarda la elección en `mpyWorkbench.pythonPath`.
- **Cambios pendientes de subir (#26)**: si el auto-sync al guardar no puede subir un archivo (por ejemplo, porque un programa lanzado con "Run file" ocupa el puerto), el archivo queda marcado como pendiente en lugar de perderse. La barra de estado muestra "MPY: N pending". Los pendientes se suben solos antes del siguiente "Run file" y después de "Stop", o al momento con el comando "Upload Pending Files" (o haciendo clic en la barra de estado). La lista se conserva al recargar VS Code.

## [0.3.5] - 2026-11-22
### Corregido
- **REPL en Windows (#36)**: "Open REPL" fallaba casi siempre. El REPL ahora corre dentro de una terminal con shell (igual que "Run file"), así que el comando y los errores quedan visibles y la terminal no se cierra si mpremote termina. Se quitaron el Ctrl-C/Ctrl-B que se enviaban a ciegas a los 500 ms: si llegaban antes de que mpremote conectara, lo abortaban con `KeyboardInterrupt`. Basado en el PR #37 de @kai-morich, aplicado a todos los sistemas.
- **Open REPL** ahora interrumpe la placa con mpremote antes de abrir la terminal (igual que `openSerial`) y siempre parte de una terminal nueva, por lo que se recupera de un intento anterior fallido.

## [0.3.4] - 2026-11-04
### Añadido
- **Sincronizar solo una subcarpeta (#7)**: nuevo ajuste `mpyWorkbench.localRoot` (p. ej. `device`). Solo esa carpeta se refleja en la placa; `.mpyignore` se aplica relativo a ella.
- **Auto-stop opcional (#5, #17, #26)**: con `mpyWorkbench.autoStopBeforeBoardAction` activado, el programa lanzado con "Run file" se detiene (Ctrl-C) antes de subir archivos, auto-sync al guardar, Run file, Stop y Soft reset, para liberar el puerto. Desactivado por defecto. Basado en la propuesta del PR #31.
- **Atajos estilo Thonny (#17)**: `F5` ejecuta el archivo activo en la placa y `Ctrl+F2` / `Cmd+F2` lo detiene. Solo con un puerto seleccionado y fuera del depurador; se desactivan con `mpyWorkbench.thonnyShortcuts`.

### Corregido
- **Symlinks (#34)**: "Upload all" y subir carpeta ahora siguen enlaces simbólicos (archivos y carpetas, sin bucles). "Download all" omite archivos que localmente son enlaces para no sobrescribir el original.
- **Upload Active File**: en Windows no convertía `\` a `/` e ignoraba `mpyWorkbench.rootPath`.

## [0.3.3] - 2026-11-04
### Seguridad
- **Inyección de comandos corregida**: Stop/Interrupt/Soft reset ejecutaban `echo -e ... > <puerto>` en un shell con el puerto sin escapar. Ahora se escribe directo al dispositivo serie (solo dispositivos de carácter) y todas las llamadas a mpremote usan `execFile` con lista de argumentos, sin shell.
- **Restricted Mode**: `mpyWorkbench.pythonPath`, `mpyWorkbench.connect` y `mpyWorkbench.rootPath` ya no se leen del workspace si no es de confianza (`restrictedConfigurations`). Igual para `python.defaultInterpreterPath`.

### Corregido
- **Windows**: los comandos usaban comillas POSIX, que cmd.exe y PowerShell no entienden. "Run file" ahora cita según el shell de la terminal (`&` en PowerShell) y el REPL lanza Python directamente, sin shell.
- **Menú contextual de Files**: Delete, Delete (board + local), Rename, New File, New Folder, Open local, Sync file ↔ board volvían a dar "command not found" (se habían desregistrado por error en 0.3.2).
- **Vista Local Files**: estaba implementada pero no declarada en `package.json`; ahora aparece con sus acciones (Upload to Board, Rename, Delete, etc.).
- **Bloqueo por puerto**: `markHealthy()` liberaba el bloqueo justo después de tomarlo, así que dos operaciones podían abrir el mismo puerto a la vez. Además, la espera ahora tiene un límite de 120 s en lugar de esperar para siempre.
- **Validación de mpremote**: se comprobaba un ejecutable `mpremote` en el PATH en lugar de `python -m mpremote`.
- **Instalación de mpremote**: usa `execFile` y reporta correctamente los fallos de pip.
- **Listado por raw REPL** (`usePyRawList`): apuntaba a un script inexistente (`thonny_list_files.py`); la ruta ahora se escapa con `repr()`.
- **REPL tras operaciones de archivos**: la terminal se recrea en lugar de enviar texto a un proceso terminado.

### Cambiado
- Logs en el canal de salida "MPY Workbench" (`MPY Workbench: Show Log`); los mensajes de depuración requieren `mpyWorkbench.debugLogging`.
- Mensajes de la UI unificados en inglés.
- Eliminado código sin uso: `boardOperations.ts`, `test.ts`, `mpremoteOperations.ts`, `monitor.ts`, `control.ts`, `miniterm_filter.py`, `scripts/check_python_deps.py`, `scripts/bench_upload.py`.
- `node_modules/`, `dist/` y el `.vsix` ya no se versionan; `vscode:prepublish` compila antes de empaquetar.
- Añadido `npm test` con tests unitarios del citado de comandos para terminal.

## [0.2.62] - 2026-02-08
### Mejorado
- **Usabilidad de errores al ejecutar (issue #14)**: Al usar "Run file", la extensión comprueba si el archivo existe en el board. Si existe, ejecuta con `mpremote exec "import <módulo>"` en lugar de `run`, de modo que los tracebacks muestran la ruta real del archivo (p. ej. `File "carpeta/archivo.py", line X`) y se puede hacer Ctrl+clic en VSCode para ir al código. Si el archivo no está en el board, se sigue usando `run` como antes.

### Cambiado
- **Etiquetas de la UI**: "Run Active File" → "Run file"; "Check for differences (local vs board)" → "Check for differences"; "Delete ALL files on Board" → "Clear Device Files"; menú "Sync Files" → "Sync utilities".

## [0.2.4] - 2025-09-13
### Cambiado
- **Migración de pyserial a mpremote**: Reemplazado el uso directo de pyserial con mpremote para todas las operaciones de comunicación serial
- **Validación de dependencias**: Actualizada la validación de Python para verificar disponibilidad de mpremote en lugar de pyserial
- **Scripts de utilidad**: Reemplazado `pyserial_tool.py` con `mpremote_tool.py` que usa comandos mpremote
- **Documentación**: Actualizadas las instrucciones de instalación y requisitos para usar mpremote

### Eliminado
- Dependencia directa de pyserial (mpremote incluye pyserial internamente)

## [0.2.0] - 2025-09-12
### Añadido
- **Integración completa con el intérprete Python de VS Code**: La extensión ahora usa automáticamente el intérprete Python configurado en VS Code en lugar de comandos hardcoded como `python3`
- **Soporte para entornos virtuales**: Compatibilidad completa con venv, conda, pyenv y otras configuraciones de Python
- **Configuración específica de Python**: Nueva opción `mpyWorkbench.pythonPath` para sobrescribir el intérprete Python específicamente para esta extensión
- **Sistema de fallback inteligente**: Detección automática de intérpretes Python con validación de dependencias (pyserial)
- **Cache inteligente**: Optimización de rendimiento con cache de 30 segundos que se actualiza automáticamente cuando cambian las configuraciones

### Mejorado
- **Compatibilidad multiplataforma**: Mejor manejo de rutas de Python en Windows, macOS y Linux
- **Gestión de errores**: Mensajes de error más claros cuando no se encuentra Python o pyserial
- **Performance**: Reducción de llamadas al sistema mediante cache inteligente
- **Terminal REPL**: Mejor integración con el intérprete Python configurado en terminales

### Cambiado
- **Comandos Python**: Todos los comandos que usaban `python3` hardcoded ahora usan el intérprete configurado en VS Code
- **Dependencias**: Validación automática de pyserial en el entorno Python correcto

## [0.0.1] - 2025-09-08
### Añadido
- Sincronización de archivos entre el sistema local y el ESP32.
- Exploración de archivos en el dispositivo.
- Apertura de terminales REPL y monitores seriales.
- Configuración para sincronización automática y rutas raíz.
