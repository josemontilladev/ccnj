# Sistema de Membresía — Confraternidad Cristiana Nueva Jerusalén

Aplicación web para registrar miembros a partir de planillas manuscritas (leídas con IA),
mantener la base de datos de la membresía y generar carnets verticales con QR de verificación.

## Arquitectura

- **Frontend**: HTML/CSS/JS sin frameworks (`index.html`, `styles.css`, `app.js`).
- **Base de datos**: Supabase (Postgres + Auth + Storage). Configuración en `config-nube.js`.
  Sin ese archivo, la app funciona en modo local con IndexedDB.
- **Fotos**: bucket `fotos` de Supabase Storage (en la tabla solo queda la URL).
- **Lectura de planillas**: función serverless `api/extract.js` (Vercel) con Gemini
  y respaldo en OpenRouter. Las claves van en variables de entorno de Vercel:
  `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` (la clave publishable).
- **Esquema de la base de datos**: `supabase.sql` (pegar en el SQL Editor de Supabase).
  Es idempotente: se puede volver a ejecutar cada vez que cambie.

## Despliegue

1. Ejecutar `supabase.sql` completo en Supabase (SQL Editor → New query → Run).
2. Definir el código de invitación (solo vive en el servidor, nunca en la app):
   ```sql
   update privado.config set valor = 'UN-CODIGO-LARGO-Y-DIFICIL' where clave = 'codigo_invitacion';
   ```
   Mientras quede el valor por defecto, el registro de cuentas nuevas está bloqueado.
3. Importar este repositorio en Vercel y definir las 4 variables de entorno.
4. Listo: la app queda en `https://<proyecto>.vercel.app`.

### Si ya tenías la app funcionando (actualización)

1. Vuelve a ejecutar `supabase.sql`. Si falla en el índice `miembros_ci_unica`, hay miembros
   con la misma cédula: la consulta comentada al final del archivo los lista; corrígelos
   desde la app y vuelve a ejecutar.
2. Define el código de invitación nuevo (paso 2 de arriba). El anterior quedó expuesto en
   versiones viejas de la app, así que usa uno distinto.
3. Entra a la app → Ajustes → **Mover fotos a Storage** (una sola vez). Sube las fotos que
   estaban en base64 dentro de la tabla al bucket y deja la base liviana.
4. Recomendado en el panel de Supabase: Authentication → Providers → Email → activar
   "Confirm email", para que las cuentas nuevas verifiquen su correo.

## Equipos de cosecha

Reemplazan a los antiguos "oikos". Cada equipo (tabla `public.equipos`) tiene un líder y sus
colaboradores; cada persona puede estar vinculada a su ficha de miembro o figurar solo con su
nombre. El rol del equipo (Líder / Colaborador) es la función que se muestra en la tabla, la ficha
y el carnet; si la persona no está en ningún equipo, se muestra su función de la planilla sin las
menciones a oikos. El texto original de la planilla no se modifica.

## Historial de cambios

- **En la app** (sección Historial): triggers en `miembros` y `equipos` escriben en
  `public.historial` quién creó, editó o borró cada registro y qué campos cambiaron. La app solo
  puede leerlo. Los miembros borrados se pueden restaurar desde ahí.
- **Del sistema**: `CHANGELOG.md`.

## Keep-alive (que Supabase no pause el proyecto)

Supabase pausa los proyectos gratuitos tras 7 días sin uso. Dos crons llaman a la función
`public.keepalive()` (definida en `supabase.sql`), que escribe una fila en `public.keepalive`:

- **Vercel**: `vercel.json` → `crons` llama a `/api/keepalive` una vez al día.
  Opcional: define `CRON_SECRET` en Vercel para que nadie más pueda llamar a esa ruta.
- **GitHub Actions**: `.github/workflows/keepalive.yml` cada 12 horas (respaldo).
  GitHub desactiva los workflows programados si el repositorio pasa 60 días sin commits;
  si llega un correo avisándolo, se reactiva en la pestaña Actions.

Para comprobarlo: `select * from public.keepalive;` muestra la última llamada y el total.

## Migración desde el Supabase anterior (respaldo)

El respaldo del proyecto viejo va en `backup/` (ignorado por git: tiene datos personales).

1. `node migracion/generar-sql.mjs backup/<archivo>.backup` crea `backup/sql/` con:
   cuentas (`01`), esquema (`02`), código de invitación (`03`), miembros en partes (`04_*`)
   y una consulta de verificación (`99`).
2. Aplícalos en orden, de una de dos formas:
   - Automática: `cd migracion && npm install && cd ..` y luego
     `node migracion/restaurar.mjs "<cadena de conexión>"` (Supabase → Connect → Session pooler).
   - Manual: pegar cada archivo, en orden, en el SQL Editor de Supabase.
3. Entra a la app → Ajustes → **Mover fotos a Storage**: las fotos del respaldo vienen en
   base64 dentro de la tabla y así pasan al bucket.

Las cuentas conservan su contraseña. Cada usuario debe iniciar sesión de nuevo porque la
sesión guardada pertenece al proyecto anterior.

## Detección de planillas duplicadas

Al subir planillas, la app evita registros repetidos en tres capas:

1. **Misma imagen** (antes de gastar la lectura de IA): se calcula el SHA-256 del archivo
   y una huella visual (dHash de 256 bits). Idéntica → se omite; muy parecida → pasa a
   revisión manual.
2. **Misma persona** (con los datos leídos): misma cédula → se omite; mismo nombre y fecha
   de nacimiento sin cédula → revisión manual (en registro individual pregunta antes de guardar).
3. **Servidor**: índice único de cédula en Postgres. Aunque dos personas registren a la vez
   o se edite una cédula, la base rechaza el duplicado.

Restaurar un respaldo JSON tampoco duplica: los miembros que ya existen se actualizan.

## Archivos que no se publican

`.vercelignore` excluye del sitio `supabase.sql`, los scripts locales y la carpeta `electron/`.

## Programa de escritorio (Windows)

`empaquetar-app.bat` genera en `electron/dist/` un instalador y una versión portable (.exe).
Es la misma app con la misma base de datos en la nube (mismas cuentas). Sirve como
alternativa si el sitio web no está disponible:

- Las librerías van dentro del programa (`electron/preparar.js` las descarga al empaquetar),
  así que abre sin internet. Tras iniciar sesión una vez, muestra la copia local de los datos
  y guarda los cambios hechos sin conexión hasta que vuelve la red.
- La lectura de planillas con IA se reenvía al servidor publicado en Vercel
  (`SERVIDOR_API` en `electron/main.js`).
- Para probarlo sin empaquetar: `cd electron && npm install && npm start`.
