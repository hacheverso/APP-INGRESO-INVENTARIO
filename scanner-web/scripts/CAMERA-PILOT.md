# Piloto privado de cámara
El piloto está apagado por defecto. No agrega registros de inventario, no usa
la API de productos/sesiones y no cambia la captura serializada o masiva.
El último par y la cuenta solo se mantienen en RAM de esta pestaña. El vídeo
se procesa localmente; el único recurso que se descarga al iniciar es el WASM
que sirve el mismo sitio. La ruta mantiene el acceso existente de Ingresados.

## Probar sin tocar producción
No usar `npm run build` para el piloto: ese script existente ejecuta
`prisma db push`. El despliegue automático de esta rama está deshabilitado.
Desde scanner-web, instalar las dependencias y generar solo el cliente de Prisma.
Luego ejecutar `NEXT_PUBLIC_INGRESADOS_CAMERA_PILOT=1 npx next build` con entorno
aislado y sin una URL real de base de datos. Para probar desde el iPhone,
servir una vista previa privada por HTTPS, solo con autenticación de pruebas.
No reutilizar credenciales ni entornos de producción.
Pruebas: `node --test scripts/camera-pilot.test.mjs` (Node 24).

## Prueba física
Abrir «Ingreso por cámara · Prueba», autorizar la cámara trasera y presentar
una caja por vez. Contrastar iPad Wi-Fi, iPhone con IMEI y consola contra el
lector actual. Verificar los valores, tiempo por caja, los casos de revisión
y que la caja repetida no aumente el contador. La prueba exige UPC y serial
marcado en la misma imagen; si están en caras opuestas o el serial no es
inequívoco, no da de alta nada. La regla de serial con prefijo S se debe
validar con etiquetas de la bodega antes de conectar inventario.
