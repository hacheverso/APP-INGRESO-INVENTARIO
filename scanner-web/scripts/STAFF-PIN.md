# Ingresados · acceso de recepción por PIN

La sesión del equipo vive en una cookie separada; no autentica ninguna ruta del
administrador existente. El administrador principal sigue usando email y
contraseña. Cada PIN tiene 10 cifras aleatorias, se muestra una vez, y renovar
o revocar cierra las sesiones vigentes. El equipo usa /equipo y solo captura y
envía lotes serializados. El administrador configura los permisos desde
/admin/equipo; en ese panel revisa lotes, confirma TRM y costos, y puede
incorporarlos al historial. No se envían ajustes ni facturas a Holded.

## Validar antes de activar
En un entorno aislado, con una copia probada, ejecutar la migración SQL aditiva
`prisma/migrations/20261205_staff_pin/migration.sql`. El historial previo sigue
intacto. La app actual no usa la nueva migración para desplegarse sola: no
ejecutar `prisma db push` ni crear tablas en producción desde el arranque.
El autodespliegue de la rama piloto está deshabilitado.

Variables del entorno aislado:
- `INGRESADOS_STAFF_PIN=1` habilita el servidor. Omitir para dejar el piloto apagado.
- `INGRESADOS_STAFF_ORIGIN` es el origen HTTPS exacto, sin barra final.
- `INGRESADOS_OWNER_ID` es el ID del usuario administrador existente, no el correo.
- `INGRESADOS_PIN_PEPPER` es un secreto separado, fuerte y de mínimo 32 caracteres.
- `JWT_SECRET` existente debe estar configurado y tener al menos 32 caracteres.
  No rotar este secreto como parte de este cambio sin evaluar las sesiones actuales.
- `NEXT_PUBLIC_INGRESADOS_STAFF_UI=1` agrega el enlace en la app durante el build.

Probar acceso desde el celular, PIN incorrecto, revocación, restauración tras
expirar, recepción y confirmación de lote con datos ficticios. Revisar reglas
de limitación por origen con el proxy del entorno. No poner los PIN en URLs,
correos grupales, logs o capturas. Para desactivar, apagar el flag del servidor
en una nueva publicación; el modo con correo y el historial no se alteran.
