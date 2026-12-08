# Laboratorio SUNAT SOL

Scraper de Ficha RUC con Chrome visible y descarga nativa. El laboratorio funciona con Node.js 24, Puppeteer y `pdftotext` de Poppler en `PATH`. Usa Puppeteer local si está instalado y puede cargar la copia instalada en `apps/api` del backend de referencia. Las consultas individuales del CLI conservan el acceso manual. El piloto consulta el modelo cifrado de credenciales SOL del backend mediante una lectura por empresa autorizada.

## Operación documental con una configuración

Guarda `operacion-sol.json` en `$env:LOCALAPPDATA\SUNAT-Documentos`. Usa rutas absolutas o relativas a ese archivo. Configura las constancias verificadas y los hashes SHA-256 de la plantilla original y del Excel examinado por el contador. La aprobación de la estructura determina el formato de entrega. La referencia de la aprobación contable identifica el Excel que se verificó.

```json
{
  "backend": "C:/Users/joana/sunat-saas-backend",
  "plantilla": "C:/Users/joana/Downloads/INFORMACION BENEFICIARIO FINAL (1).xlsx",
  "muestra": "C:/ruta/al/Excel-revisado.xlsx",
  "salida": "C:/Users/joana/sunat-scraping-lab/outputs/entrega-sol",
  "minutos": 60,
  "excel": {
    "aprobado": true,
    "referencia": "<constancia contable>",
    "plantillaSha256": "<hash de la plantilla>",
    "muestraSha256": "<hash del Excel revisado>"
  },
  "piloto": ["<RUC 1>", "<RUC 2>", "<RUC 3>"],
  "empresas": [
    { "ruc": "<RUC 1>", "autorizada": true, "referencia": "<constancia>" },
    { "ruc": "<RUC 2>", "autorizada": true, "referencia": "<constancia>" },
    { "ruc": "<RUC 3>", "autorizada": true, "referencia": "<constancia>" }
  ],
  "lote": { "autorizado": false, "referencia": "" }
}
```

Incluye las demás empresas autorizadas en `empresas`. Para obtener los hashes en minúscula usa `(Get-FileHash -Algorithm SHA256 -LiteralPath $Archivo).Hash.ToLowerInvariant()`. El archivo contiene referencias, RUC y rutas. Las credenciales siguen en el almacén del backend.

```powershell
Set-Location 'C:\Users\joana\sunat-scraping-lab'
node scraper.mjs --procesar-sol
```

El mismo comando inicia el piloto o lo reanuda. Cuando termina el piloto, devuelve sus tiempos. En una ejecución posterior, comprueba la integridad de los tres expedientes y la autorización de inicio del lote antes de recorrer el resto. Para registrar esa autorización, actualiza una vez `lote.autorizado` y `lote.referencia` en el mismo archivo. Cada ejecución omite las empresas sin una credencial activa y única y las deja identificadas en el control. Ante una restricción o un rechazo de SUNAT, se detiene la cola y se conserva el punto de reanudación. Node, Chrome/Puppeteer, Python con `lxml` y `openpyxl`, y `pdftotext` son las dependencias locales.

`node scraper.mjs --procesar-sol --publicar-parcial` usa únicamente archivos locales del piloto. Verifica la Ficha RUC guardada, aplica la evidencia de T-Registro que coincide con ella y publica en `RUC - razón social/Parcial/`. El control indica qué empresas tienen entrega parcial y cuáles siguen pendientes de Ficha RUC. Los datos sin respaldo quedan en blanco y las declaraciones sin evidencia quedan pendientes. El piloto mantiene su punto de reanudación para repetir el comando habitual en una ejecución explícita cuando vuelva el acceso. Una entrega posterior queda en la carpeta de la empresa y conserva el expediente parcial publicado.

Ante un problema de acceso durante el piloto, el comando detiene la cola y publica los parciales que pueda preparar localmente. El progreso registra `credenciales_rechazadas` cuando SUNAT lo indica expresamente, `respuesta_sin_confirmar` cuando vence la espera sin confirmación, `acceso_interrumpido` ante una interrupción de la comunicación tras el envío y `restriccion_sol` ante un bloqueo o aviso del portal. Cada sesión envía el formulario una sola vez.

Para diagnosticar únicamente la Ficha RUC de la primera empresa autorizada del piloto, ejecuta `node scraper.mjs --procesar-sol --validar-ficha`. Si ya existe su original guardado, compara el RUC del PDF y reutilízalo. En caso contrario abre una sola sesión y, si supera el cotejo, guarda el PDF en el estado del piloto para que se reutilice en la siguiente ejecución. El diagnóstico de consola muestra etapas, conteos de marcos y tipos de superficie. Omite páginas completas, valores de formularios, cookies, identificadores de empresa y URLs de sesión.

`node scraper.mjs --procesar-sol --validar-integral` ejecuta una prueba real con la empresa interrumpida del piloto, o con la primera autorizada si no existe una interrupción. Usa la misma autenticación, verificación del RUC, descarga o reutilización de Ficha RUC, consulta de T-Registro y generación de Excel que el piloto. Guarda los documentos y el registro del intento en `outputs/validacion-integral-*`. La carpeta del piloto y la entrega anterior se conservan. Si la consulta de T-Registro queda pendiente, la salida identifica ese estado y registra cuántas consultas se conciliaron. Conviene reservar este modo para una ejecución real autorizada porque cada invocación inicia una sesión nueva.

Con `--validar-integral --ruc <RUC>` puedes seleccionar una sola empresa del piloto autorizado. Antes de consultar T-Registro se coteja el RUC visible en SOL. Se reutiliza el PDF archivado cuando su estructura, título y RUC pasan la validación.

La validación integral usa el mismo descargador y la misma navegación de `--ficha-ruc --sol-oficial`. Antes de descargar, comprueba los PDF guardados para el RUC autorizado. El criterio operativo de vigencia de esta validación es la fecha de emisión del día de la ejecución en Lima, leída del PDF. El Excel utiliza la plantilla original indicada en `plantilla` y coteja su SHA-256 con la aprobación contable.

`node scraper.mjs --procesar-sol --comparar-acceso` prepara el mismo formulario en un Chrome dedicado. Al aparecer `espera_clic_manual`, el operador pulsa «Aceptar» una sola vez. Este modo termina al confirmar el menú o al vencer la espera. Ambos modos registran si el clic llegó al botón, si Chrome disparó la validación o el evento `submit` y qué métodos y estados HTTP observó en el marco del formulario. La traza omite credenciales, cuerpos y URLs. Un clic observado y un evento `submit` representan señales distintas, pues un formulario puede usar JavaScript para iniciar su solicitud.

`node scraper.mjs --procesar-sol --inspeccionar-ficha` permite un único ingreso manual en un Chrome dedicado para la empresa interrumpida del piloto. Inspecciona el menú visible y los marcos de SOL sin registrar datos de la empresa ni URLs de sesión. Ante una ruta incompleta, mantiene la sesión para que el operador pueda abrir «Ficha RUC». La descarga usa el control oficial y el cotejo de RUC existente. La validación integral comienza después de esa descarga y conserva los resultados en una carpeta separada del piloto. Los avisos, CAPTCHAs y restricciones detienen la automatización.

El proceso entrega una carpeta `RUC - razón social` por expediente procesado con `Beneficiario-final.xlsx`, el original `Ficha-RUC.pdf`, `T-Registro/`, `Declaraciones/` y `Pendientes.md`. `Control-general.xlsx` registra los 139 RUC del índice, el estado, las fuentes obtenidas, los campos pendientes, errores y tiempos. Cierra el libro antes de actualizarlo. Reconstruye el control sin abrir SUNAT con `node scraper.mjs --control-sol`. Ambos comandos admiten `--config <ruta>`.

La consulta de identificación de T-Registro genera evidencia conciliada en JSON. El reporte original de T-Registro y las descargas de declaraciones presentadas siguen pendientes de comprobación autenticada. La carpeta `Declaraciones/` queda vacía cuando no se obtuvo un original. Una constancia de presentación documenta el envío. Los datos del Excel requieren evidencia por persona y concepto.

«Registro individual» pertenece al menú de T-Registro. El diagnóstico identifica el selector conocido, una coincidencia exacta en la rama de T-Registro, una carga posterior al primer sondeo o un control que sigue sin poder confirmarse al vencer la espera. Si la consulta complementaria queda pendiente, el expediente conserva la Ficha RUC y las consultas ya conciliadas. El motivo queda en `Pendientes.md` y `progreso.json` registra el estado de la consulta. Las restricciones de SUNAT y los errores de identidad detienen la ejecución y conservan el punto de reanudación.

### Diagnóstico local de navegación

`src/sol-catalog.mjs` contiene las rutas y selectores de Ficha RUC y T-Registro. El motor recorre esas rutas mediante los controles conocidos. Si una rama está abierta o su hijo ya es visible, evita volver a pulsarla. Si falta un control de Ficha RUC, registra los controles visibles y detiene la navegación sin escribir en el buscador. Un control ambiguo o deshabilitado también detiene la ruta.

La guía oficial documenta «Mi RUC y otros registros» → «Mis datos del RUC» → «RUC» → «Ficha RUC». La ficha del servicio denomina «Mi RUC» al tercer nivel. El catálogo admite esa variante y otros rótulos acotados en el nivel correspondiente del menú. Las pruebas locales cubren identificadores alternativos, menús enmarcados y la reutilización de una ficha que ya está abierta. [Guía de SUNAT](https://orientacion.sunat.gob.pe/sites/default/files/inline-files/Ficha%20RUC.pdf) · [Ficha del servicio](https://www.gob.pe/7475-obtener-ficha-ruc-electr-nica)

En la inspección real de la segunda empresa del piloto, el acceso llegó al menú tras un único clic. Después de seleccionar «Empresas», el inventario del menú sólo encontró el nodo de primer nivel `#nivel1_60`. La rama de RUC no apareció por el selector conocido ni por los rótulos alternativos, y el buscador tampoco confirmó la opción. La traza no permite identificar el rótulo de `#nivel1_60` ni atribuir la ausencia a un permiso específico. La ejecución se detuvo antes de abrir o descargar la ficha, por lo que no se inició la validación integral.

El código anterior prefería el buscador de Ficha RUC cuando estaba visible y podía pulsar de nuevo una rama abierta con un hijo de carga lenta. La transición a T-Registro también podía interpretar como nueva una lista que ya estaba visible. Las pruebas locales cubren esos estados con páginas simuladas. El fallo de autenticación en el que permanece el formulario ocurre antes de ejecutar la navegación.

La espera del menú es de hasta 15 segundos por control. Tras pulsar la opción final, la espera es independiente y admite hasta 45 segundos para Ficha RUC y 15 para Registro individual. Al pasar de Ficha RUC a T-Registro, «Inicio» se usa para recuperar el menú si falta la rama compartida. Sólo se usa una lista visible de T-Registro que aparezca tras la transición en un marco oficial de la sesión vinculada. Los diagnósticos registran el paso, el tiempo y los marcos previos descartados sin incluir RUC, datos del formulario ni URLs de sesión. La evidencia disponible no confirma cuál de estos estados ocurrió en las sesiones antiguas que fallaron.

### Comparación con las ejecuciones anteriores

El historial del 5 de diciembre conserva el código y la salida de una autenticación automática que llegó al menú, verificó el RUC y descargó el PDF. El formulario oficial, los tres selectores de entrada, el botón y la espera del menú siguen siendo los mismos. La consulta histórica de T-Registro quedó documentada en otro expediente, con dos consultas de Registro individual y una de Búsqueda de Persona archivada. Esos registros respaldan las etapas por separado. El modo `--validar-ficha` puede reutilizar un PDF sin abrir SUNAT y por sí solo no acredita un acceso real.

En la primera empresa del piloto, dos expedientes vinculados al mismo PDF tenían 2 y 24 filas de socios. El flujo autenticado construía la lista a partir del HTML y usaba el PDF para contrastar las filas que ya tenía. Ahora conserva también las identidades inequívocas del PDF y documenta las diferencias con el HTML. El acceso verifica que los campos conserven los valores esperados antes del clic. El diagnóstico resume las solicitudes y estados HTTP observados tras el clic sin registrar sus cuerpos ni URLs. Un formulario persistente por sí solo sigue siendo un resultado sin confirmar.

El buscador de la ejecución histórica comprobada buscaba el rótulo exacto sin distinguir mayúsculas en todos los marcos del menú oficial. Una revisión posterior limitó los resultados al documento principal y exigió la misma capitalización. Se recuperó el alcance histórico de los resultados y se conservó la comprobación de visibilidad y coincidencia única.

Las comprobaciones reales del 7 de diciembre usaron la segunda empresa del piloto. La primera llegó al menú autenticado después de observar una solicitud y un HTTP 302. La ruta se detuvo al buscar Ficha RUC. En la comprobación posterior a la recuperación del buscador, el formulario permaneció visible tras el único clic y el diagnóstico no observó una solicitud POST asociada al marco oficial de acceso. Esa señal por sí sola no identifica la causa ni demuestra un rechazo de credenciales. La operación se detuvo allí y la comprobación real completa hasta Excel quedó pendiente.

En la comprobación posterior con la traza del formulario, el clic automático llegó al botón y Chrome registró un POST de documento con HTTP 302 seguido de un GET de documento con HTTP 200. El formulario desapareció y el menú autenticado quedó sin confirmar. El envío no se repitió. La comparación requiere observar el clic manual en el mismo formulario con la misma traza.

El clic manual comparado confirmó el cambio del campo y su pérdida de foco antes de pulsar el botón. En el envío automático anterior esos eventos ocurrieron después de iniciar la pulsación. El envío automático ahora deja que el campo pierda el foco y vuelve a cotejar los valores antes del clic. El clic manual y la comprobación automática ajustada llegaron al menú con la secuencia de navegación POST 302, GET 302 y GET 200. La comparación registra esa diferencia de orden y el resultado observado sin atribuirle por sí sola los fallos intermitentes anteriores. El flujo integral se detuvo en Ficha RUC porque el buscador oficial no mostró una coincidencia nueva y exacta. En esta comprobación se conservó la navegación existente.

El JSON de operación sirve también como archivo de autorizaciones para `--simular-importacion-sol --autorizaciones <ruta>`. Revisa el plan y el recuento antes de una importación posterior con el comando de escritura independiente.

### Producción por lotes

Desde PowerShell, valida la siguiente empresa autorizada con credencial activa y luego inicia un lote de hasta 30 expedientes nuevos.

```powershell
Set-Location 'C:\Users\joana\sunat-scraping-lab'
node scraper.mjs --procesar-sol --produccion --validar-reducido
node scraper.mjs --procesar-sol --produccion --tamano-lote 30 --minutos 60
```

Para reanudar, repite el comando del lote. La ejecución comprueba los documentos ya guardados, recupera las publicaciones interrumpidas y continúa con las empresas pendientes que tienen autorización documentada y una sola credencial activa. Cuando se compruebe la estabilidad, usa `--tamano-lote 50`. El tiempo máximo se configura con `--minutos`. Un CAPTCHA, una restricción o una autenticación sin confirmar detienen el lote. Cada nueva ejecución requiere una orden explícita.

En la carpeta de salida configurada, `Produccion/Control-general.xlsx` registra cada empresa del índice. Cierra ese Excel antes de ejecutar el comando. El expediente se publica al terminar cada empresa y el avance se conserva en `outputs/produccion-*/progreso.json`. Conserva esa carpeta al reiniciar. Las entregas anteriores permanecen en sus ubicaciones.

El expediente usa la plantilla con aprobación contable y un PDF original cuyo RUC se verifica antes de reutilizarlo. La Ficha RUC archivada mantiene su fecha de emisión. T-Registro incorpora la evidencia archivada que coincide con el PDF y registra las consultas o el reporte que queden pendientes. Los campos sin evidencia quedan en blanco.

## Piloto de tres empresas

Primero verifica la salida con datos ficticios mediante `node --test` y `python test/verifica-plantilla.py <plantilla>`. Entrega al contador el Excel de muestra y el reporte de pendientes en `outputs/muestra-contador-ficticia/`.

El índice de este laboratorio contiene 139 RUC únicos. En 54 registros se repite la referencia de RUC en la hoja de origen. El índice contiene 26 celdas por revisar. Los estados existentes son de revisión y la inclusión en el archivo no acredita autorización. El piloto deduplica por RUC y exige tres RUC distintos del índice con referencia a la autorización que el responsable haya verificado para cada empresa.

Después de la aprobación, conserva fuera del repositorio un JSON con esta estructura. Los valores siguientes son ejemplos de campos, no una aprobación:

```json
{
  "excel": {
    "aprobado": true,
    "referencia": "<constancia de aprobación del contador>",
    "muestraSha256": "<SHA-256 en minúsculas del Excel revisado>",
    "plantillaSha256": "<SHA-256 en minúsculas de la plantilla original>"
  },
  "empresas": [
    { "ruc": "<RUC de 11 dígitos>", "autorizada": true, "referencia": "<constancia>" },
    { "ruc": "<RUC de 11 dígitos>", "autorizada": true, "referencia": "<constancia>" },
    { "ruc": "<RUC de 11 dígitos>", "autorizada": true, "referencia": "<constancia>" }
  ]
}
```

```powershell
node scraper.mjs --piloto --plantilla '<plantilla-original.xlsx>' --muestra 'outputs/muestra-contador-ficticia/beneficiario-final-muestra.xlsx' --aprobacion '<aprobacion-local.json>' --backend 'C:\Users\joana\sunat-saas-backend' --minutos 60
```

El límite predeterminado es de 60 minutos por ejecución. Cada empresa obtiene un navegador y contexto nuevos. El piloto requiere una credencial SOL activa y única en el backend. El adaptador reutiliza los getters cifrados y el validador existentes en un proceso local que se cierra tras la lectura. El formulario SOL se usa en su origen HTTPS verificado. El aviso y el PDF deben identificar el mismo RUC que la sesión y la aprobación. Ante CAPTCHA, bloqueo, rechazo, aviso impeditivo o cualquier error operativo, el piloto detiene la cola y registra el motivo sin copiar el texto de SUNAT. Antes de reanudar, resuelve el bloqueo por la vía autorizada.

El directorio estable del piloto contiene `progreso.json` y un expediente por empresa. Para continuar tras una interrupción, usa los mismos argumentos y archivos aprobados. El piloto comprueba la integridad de cada expediente completado, valida el original antes de reutilizarlo y conserva las consultas conciliadas de T-Registro. El Excel, el original certificado, el reporte de pendientes y la evidencia interna se guardan bajo el mismo expediente. T-Registro reutiliza evidencia previa ligada al mismo PDF y, para socios sin evidencia, consulta el registro individual activo. La descarga de su reporte original sigue pendiente de validación. No se abren rutas de declaraciones durante el piloto.

`progreso.json` registra los segundos del intento completado por empresa, los intentos anteriores registrados, si la Ficha RUC se descargó o reutilizó y la estimación para el tamaño del índice al completar las tres. La estimación usa el promedio y el rango observado. Si se reutilizaron originales o consultas, esa extrapolación refleja la combinación observada y puede subestimar un lote sin archivos previos.

### Operación desde PowerShell

Ejecuta estos comandos con Node.js 24, Chrome/Puppeteer, Python con `lxml` y `pdftotext`. La consola y el proceso de Node funcionan independientemente de Codex.

```powershell
$Lab = 'C:\Users\joana\sunat-scraping-lab'
$Backend = 'C:\Users\joana\sunat-saas-backend'
$Plantilla = 'C:\Users\joana\Downloads\INFORMACION BENEFICIARIO FINAL (1).xlsx'
$Muestra = Join-Path $Lab 'outputs\entrega-contador-piloto-2026-12-04\beneficiario-final-representantes.xlsx'
$Cli = Join-Path $Lab 'scraper.mjs'
$Privado = Join-Path $env:LOCALAPPDATA 'SUNAT-Documentos'
$AprobacionPiloto = Join-Path $Privado 'aprobacion-piloto.json'
$AprobacionLote = Join-Path $Privado 'aprobacion-lote.json'
New-Item -ItemType Directory -Path $Privado -Force | Out-Null
node $Cli --verificar-credenciales --backend $Backend
```

La comprobación consulta la conexión y la estructura del almacén y comprueba que haya una clave de cifrado configurada. No muestra secretos ni abre SUNAT. Después de obtener las constancias, registra exactamente tres empresas y la aprobación del Excel indicado en `$Muestra`. Si el contador revisa otro Excel, cambia `$Muestra` antes de generar los hashes.

```powershell
$ExcelAprobado = @{
    aprobado = $true
    referencia = (Read-Host 'Referencia de la aprobación contable').Trim()
    muestraSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Muestra).Hash.ToLowerInvariant()
    plantillaSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Plantilla).Hash.ToLowerInvariant()
}
$TresEmpresas = @(1..3 | ForEach-Object {
    @{
        ruc = (Read-Host "RUC autorizado $_").Trim()
        autorizada = $true
        referencia = (Read-Host "Referencia de la autorización $_").Trim()
    }
})
@{ excel = $ExcelAprobado; empresas = $TresEmpresas } |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $AprobacionPiloto -Encoding utf8
node $Cli --verificar-credenciales --backend $Backend --aprobacion $AprobacionPiloto
```

La segunda comprobación verifica también que cada una de las tres credenciales autorizadas sea única, activa y legible en el backend. Inicia el piloto o reanúdalo con los mismos archivos y orden de empresas. Si se detuvo por una restricción o autorización, resuelve la causa antes de reanudar.

```powershell
$ArgsPiloto = @('--plantilla', $Plantilla, '--muestra', $Muestra, '--aprobacion', $AprobacionPiloto)
node $Cli --piloto @ArgsPiloto --backend $Backend --minutos 60
```

Para consultar el progreso durante la ejecución, vuelve a definir las rutas y `$ArgsPiloto` en una segunda consola y ejecuta:

```powershell
node $Cli --progreso-piloto @ArgsPiloto
```

Cuando el piloto esté completado y revisado, registra la autorización de inicio del lote posterior. El CSV de entrada es local y tiene las columnas `ruc` y `referencia`. Incluye únicamente empresas con constancia expresa y conserva el orden de procesamiento. Para reanudar el lote, vuelve a ejecutar el mismo comando con los mismos archivos.

```powershell
$CsvAutorizadas = Join-Path $Privado 'empresas-autorizadas.csv'
$ExcelAprobado = (Get-Content -LiteralPath $AprobacionPiloto -Raw | ConvertFrom-Json).excel
$EmpresasLote = @(Import-Csv -LiteralPath $CsvAutorizadas | ForEach-Object {
    @{ ruc = $_.ruc.Trim(); autorizada = $true; referencia = $_.referencia.Trim() }
})
@{
    excel = $ExcelAprobado
    empresas = $EmpresasLote
    lote = @{ autorizado = $true; referencia = (Read-Host 'Referencia de autorización de inicio del lote').Trim() }
} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $AprobacionLote -Encoding utf8
$ArgsLote = @('--plantilla', $Plantilla, '--muestra', $Muestra, '--aprobacion', $AprobacionLote,
    '--aprobacion-piloto', $AprobacionPiloto)
node $Cli --lote @ArgsLote --backend $Backend --minutos 60
node $Cli --progreso-lote @ArgsLote
```

El lote posterior comprueba que el piloto se completó, verifica los hashes de sus expedientes y excluye sus empresas de la cola. Conserva el límite por ejecución y los puntos de reanudación del piloto.

### Cobertura del almacén SOL

```powershell
node scraper.mjs --cobertura-credenciales --backend "$HOME\sunat-saas-backend"
```

La consulta usa el modelo del backend en modo de solo lectura y solicita únicamente `ruc` y `activo` para los RUC del índice. Genera un JSON con el resumen y el detalle por empresa en `outputs/cobertura-sol/`. Los registros duplicados son las filas adicionales del almacén para un mismo RUC, independientemente de su estado. Las empresas con credenciales activas pueden aparecer también entre las que tienen duplicados o inactivos.

El comando busca `aprobacion-piloto.json` y `aprobacion-lote.json` en `$env:LOCALAPPDATA\SUNAT-Documentos`. Para consultar otros archivos, indica sus rutas con `--autorizaciones <archivo.json>`, una vez por archivo. Una empresa figura con autorización documentada cuando existe una entrada con `autorizada: true` y referencia explícita, siempre que ninguna entrada consultada marque `autorizada: false`. La auditoría no abre SUNAT ni prueba la validez de las credenciales.

### Simulación de importación SOL

```powershell
node scraper.mjs --simular-importacion-sol --archivo "$HOME\Downloads\CLAVE SOL.xlsx" --backend "$HOME\sunat-saas-backend"
```

Requiere Python con `openpyxl`. Lee el Excel en memoria y consulta solo `ruc` y `activo` en el almacén. El reporte local queda en `outputs/simulacion-importacion-sol/` y contiene el cruce, las coordenadas de los bloques y el identificador del plan. Reconoce etiquetas como `RUC`, `USUA`, `CUENTA` y `CLAVE`. Los datos sin una etiqueta inequívoca, las fórmulas, las credenciales distintas para un mismo RUC y las asociaciones dudosas quedan para revisión. Los duplicados idénticos del mismo RUC se cuentan una vez al preparar el plan.

Para simular con constancias verificadas, repite `--autorizaciones <archivo.json>` por cada archivo. La importación definitiva requiere una orden expresa, los archivos de autorización y el identificador del plan de una simulación con esos mismos datos. El comando diferenciado `--importar-credenciales-sol` relee el Excel y las constancias, recalcula el plan, verifica la unicidad de RUC en el almacén y usa el cifrado del modelo del backend dentro de una transacción de inserción. Cualquier registro existente impide insertar para ese RUC, aunque esté inactivo. Ninguno de los dos comandos abre SUNAT.

## Comandos

```powershell
node scraper.mjs --check-browser
node --test
node scraper.mjs --explorar
node scraper.mjs --explorar --sol-oficial
node scraper.mjs --ficha-ruc --sol-oficial
node scraper.mjs --t-registro --sol-oficial
node scraper.mjs --explorar --url-pruebas <URL-autorizada>
node scraper.mjs --ficha-ruc --url-pruebas <URL-autorizada>
```

- `--check-browser` arranca Chrome y carga una página local.
- `--explorar` sin URL comprueba el control de entrada de la portada pública de SOL. Con URL de pruebas, abre el acceso de consultas si encuentra un control visible con ese rótulo, o deja Chrome en la entrada configurada para que el operador continúe. Tras la autenticación informa cantidades de ventanas e iframes y rótulos conocidos visibles.
- `--explorar --sol-oficial` abre Chrome visible y maximizado, pulsa «Ingresar» en «Mis trámites y consultas» desde la portada oficial y espera el menú tras el acceso manual. La navegación sigue las redirecciones normales del portal.
- `--ficha-ruc --sol-oficial` espera el acceso manual de una sola empresa, navega por el menú Empresas y contrasta el RUC de la ficha autenticada con el aviso y el PDF. Introduce las credenciales y completa cualquier CAPTCHA exclusivamente en Chrome.
- `--ficha-ruc --url-pruebas <URL-autorizada>` usa el flujo por rótulos y requiere terminal interactiva. Tras el acceso manual, escribe `LISTO` y luego el RUC esperado en la entrada oculta.
- `--t-registro --sol-oficial` enumera las empresas autorizadas en `operacion-sol.json`. Selecciona por número en la terminal o con `--empresa 1`. `--config <ruta>` permite usar otro archivo de autorizaciones. El comando abre la misma sesión oficial que Ficha RUC y coteja la empresa después del acceso manual en Chrome. Solicita el TR5 de datos laborales del trabajador y guarda el ZIP original en `descargas/t-registro/` cuando SUNAT marca el ticket como terminado. Si el ticket sigue pendiente, reanuda con la misma empresa y `--ticket <número>`. `--todo` sigue deshabilitado.
- Con `--entrada-manual`, el operador pulsa «Ingresar» una sola vez en la portada de SUNAT y el comando espera la ventana oficial sin pulsar el enlace. Se conserva la comprobación del origen y de la ventana que abrió el acceso.

En Windows, Puppeteer usa Google Chrome instalado y crea un perfil temporal y un contexto nuevo por ejecución. El acceso parte de la portada oficial y espera que la ventana vinculada muestre el formulario de SUNAT. La traza de acceso registra tipos de superficie, códigos HTTP y la presencia del encabezado `Set-Cookie`. Omite URLs de sesión, valores de cookies y credenciales. Si SUNAT devuelve HTTP 502 durante la apertura, la ejecución se detiene sin reintentar.

En la comprobación real con Chrome instalado 158.0.8127.108, la portada de SUNAT devolvió HTTP 200 y un encabezado `Set-Cookie`. Tras pulsar el enlace, no se detectó una ventana vinculada dentro del plazo. Esa ejecución terminó antes de OAuth: no se observó un HTTP 502 ni se pudo confirmar la autenticación. El ingreso manual desde Chrome normal sigue siendo el resultado de referencia reportado por el operador.

El archivo confirmado se guarda en `descargas/ficha-ruc/ficha-ruc-<uuid>.pdf`. Chrome descarga el archivo en un directorio temporal y se conserva el original tras comprobar el RUC visible antes de descargar, la estructura del PDF, su título y el RUC del encabezado. La salida muestra la ruta y el SHA-256. SUNAT ofrece una opción de validación de documentos con firma digital. [Orientación de SUNAT](https://orientacion.sunat.gob.pe/7002-8-actualizacion-de-datos-en-el-ruc-2)

La URL de pruebas debe ser HTTPS y sin parámetros. HTTP se admite en loopback para pruebas locales. El entorno autenticado requiere autorización previa del operador. Las búsquedas de controles y la aceptación de la descarga se limitan al origen configurado, así que una instalación de pruebas con varios orígenes requiere identificar y autorizar cada uno antes de adaptar el flujo.

## Estado de verificación

- En la prueba oficial autenticada se verificaron la ventana de ingreso, el menú Empresas, la ruta de Ficha RUC, el iframe de otro origen y la descarga nativa del original. Coincidieron los RUC de la ficha, el aviso y el encabezado del PDF.
- El PDF oficial tenía cuatro páginas. La comprobación local de la firma CMS separada confirmó criptográficamente la integridad de los bytes firmados y que los intervalos cubren el archivo completo salvo la propia firma. La comprobación se hizo para ese archivo sin validar la cadena del certificado. El CLI automatiza la comprobación de estructura y RUC.
- Las pruebas locales cubren la señal de sesión, la ruta oficial con selectores observados y DOM simulado, ventanas e iframes, el rechazo de un RUC discordante antes de descargar, HTML y PDF truncado, y la conservación de bytes.
- La descarga del TR5 se prueba en Chrome con un entorno simulado. En la prueba real con una empresa seleccionada desde la configuración, el acceso compartido con Ficha RUC agotó la espera de la ventana de autenticación. La entrada asistida abrió la portada oficial, pero tampoco detectó una ventana de acceso dentro de su plazo. No se enviaron credenciales ni se registró un pedido. Queda pendiente validar el TR5 real en una sesión autenticada.

La [Skill sunat-scraping](.cursor/skills/sunat-scraping/SKILL.md) incluye una [referencia de controles, errores y límites](.cursor/skills/sunat-scraping/references/sol.md).

## Beneficiario final

```powershell
node scraper.mjs --beneficiario-final --plantilla 'C:\ruta\plantilla-original.xlsx'
node scraper.mjs --beneficiario-final --plantilla 'C:\ruta\plantilla-original.xlsx' --pdf-ficha 'C:\ruta\ficha-ruc-certificada.pdf'
node scraper.mjs --beneficiario-final --solo-pdf --plantilla 'C:\ruta\plantilla-original.xlsx' --pdf-ficha 'C:\ruta\ficha-ruc-certificada.pdf'
python test/verifica-plantilla.py 'C:\ruta\plantilla-original.xlsx'
```

El comando busca por defecto `INFORMACION BENEFICIARIO FINAL (1)(1).xlsx` en la raíz del laboratorio. Requiere Python con `lxml` y `pdftotext`. La verificación de plantilla además requiere `openpyxl` para reabrirla en modo de inspección. Si se proporciona un PDF original anterior, se valida que corresponda al mismo RUC autenticado antes de reutilizarlo en el contraste.

`--solo-pdf` genera el expediente sin abrir Chrome. Incorpora las consultas archivadas de T-Registro vinculadas al mismo SHA-256 del PDF y conciliadas por documento, nacimiento y nombre. Los campos sin evidencia quedan pendientes.

La salida se guarda por empresa y consulta en `descargas/beneficiario-final/`. El directorio contiene el PDF original, el JSON con procedencia por campo, una copia completada de la plantilla y un reporte de pendientes. El archivo conserva las dos hojas del modelo inspeccionado y la validación nativa de Excel. Las filas de socios comienzan en la 7 y su condición de beneficiario final queda pendiente en el reporte.

En la prueba autenticada se observó un representante legal y tres socios. Los documentos, fechas de nacimiento y porcentajes de los tres socios coincidieron con el PDF. Se vio la ruta de «Consultas y reportes» de T-Registro y el menú de Derechohabientes. La descarga de reportes complementarios y el acceso de consulta de FV 1605 y FV 3800 siguen pendientes de verificación.

La [referencia de beneficiario final](.cursor/skills/sunat-scraping/references/beneficiario-final.md) incluye el mapeo y el procedimiento de prueba.

## Prueba de acceso con Playwright

```powershell
node src/sol-playwright.mjs --comprobar-portada
node src/sol-playwright.mjs 'C:\ruta\ficha-ruc-certificada.pdf'
```

La prueba abre Chrome visible en un contexto dedicado. Usa la portada HTTPS oficial y espera el acceso manual del operador. En el segundo comando coteja el RUC del certificado con la Ficha RUC de la sesión y enumera candidatos de consulta del menú. Requiere Playwright local o el entorno de dependencias de Codex. Los selectores de formularios, filtros y anexos deben comprobarse con la empresa antes de automatizar las consultas.
