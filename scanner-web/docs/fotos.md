# Fotos de Ingresados y Lista en Vivo

## Conexión

Configurar en el proyecto ingresadosapp, con valores separados por entorno, sin guardar secretos en Git ni en el navegador.

- PHOTO_EDITOR_EMAIL identifica la cuenta de Ingresados que administra el catálogo de MR. Se necesita JWT_SECRET configurado.
- PHOTO_GOOGLE_CREDENTIALS contiene el JSON de una cuenta de servicio dedicada con Google Sheets API habilitada. Compartir CONTROL INVENTARIO como editor y el espejo LISTA EN VIVO como lector con su client_email. Proteger los rangos ajenos a PRODUCTOS!E si corresponde. No conceder acceso a otros archivos.
- Usar HOLDED_API_KEY del entorno de la empresa. La acción solo llama a la lista y al endpoint de imagen de un producto existente.

No ejecutar pruebas de escritura de una vista previa contra producción. Para probar en un entorno aislado usar copias de las dos hojas, ajustar los identificadores de documento y pestaña en photo-sheets.ts y conectar una empresa de prueba de Holded y una BD de prueba. Verificar los permisos, la URL de la imagen y una respuesta real del endpoint de imagen antes de promover. El build de Vercel no aplica migraciones.

## Operación

En Productos o Inventario, abrir la ficha existente, cambiar solo la URL por un enlace HTTPS directo nuevo, pulsar Revisar foto, verificar las filas y confirmar. El botón de consulta también permite revisar el enlace de Lista en Vivo. El proceso requiere una ficha local y una coincidencia única en Holded. Las filas idénticas por UPC, SKU y nombre reciben la misma URL en E. Nunca se fusionan registros. Si hay códigos compartidos con otras referencias, corregir primero la identificación con el responsable del catálogo. Usar otra URL si cambió el archivo para evitar miniaturas antiguas.

El script de publicación existente copia P de CONTROL INVENTARIO API en A del espejo. Las escrituras de la API pueden depender del temporizador de cinco minutos. Verificar el enlace después de la siguiente publicación y abrir de nuevo el catálogo. Las piezas ya exportadas no se modifican.

## Recuperación

No hay transacción distribuida. Si falla Google tras aceptar Holded, se conserva la ficha local anterior y se informa la etapa. Recargar la ficha y revisar ambas fuentes antes de reintentar con la misma imagen. Si el fallo ocurre tras la escritura en Sheets, comprobar el historial de versiones de PRODUCTOS y restaurar solo los enlaces afectados si procede. Evitar ordenar la hoja durante la operación. Se relee antes de escribir, pero el bloqueo de PostgreSQL no impide una edición simultánea externa en Google. No se modifican stock, ventas, costos, facturas ni fórmulas.

Ejecutar con Node 24 desde scanner-web mediante `node --test tests/photo.mjs` y `npx tsc --noEmit`.
