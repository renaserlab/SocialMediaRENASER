# Rendimiento de carga — diagnóstico, arquitectura y operación
>
> **Actualizado el 27 de agosto de 2026.** Varias afirmaciones de este
> documento dejaron de ser ciertas al migrar el backend a AWS. Lo medido y
> corregido está en [`Z_AUDITORIA_RENDIMIENTO_2026-08.md`](Z_AUDITORIA_RENDIMIENTO_2026-08.md).


Trabajo realizado en la rama `Edson` (agosto 2026). Objetivo: que abrir la
aplicación y recorrer muro, imágenes, videos y shorts se sienta inmediato,
aplicando los principios de las redes de video (caché local → metadata →
poster → prefetch → video optimizado → HLS), sin sobreingeniería para el
volumen actual.

## 1. Diagnóstico (medido contra producción, 2026-08-20)

| Cuello de botella | Medida |
| --- | ---: |
| Render (plan free) dormido: `GET /health` frío | **22.8 s** |
| `GET /health` caliente | ~0.25 s |
| `GET /api/v1/posts` caliente (TTFB) | 0.64–2.2 s |
| Timeout del móvil (20 s) vs arranque frío (23 s) | **el primer feed del día fallaba** |
| Media del feed actual (11 posts) | **372.9 MB** |
| Videos existentes (3) | 96 / 161 / 101 MB — 1080p H.264 a 10–12.5 Mbps |
| Fotos originales servidas al muro | hasta 6.1 MB (3060×4080) |
| Firmas de Storage | cada arranque refirmaba TODO → URL nueva → la caché de disco de expo-image no reconocía nada y se re-descargaba el muro entero |
| CDN (Cloudflare de Supabase) | `cache-control: no-cache`, `MISS/REVALIDATED`; el TTFB de Storage es 0.4–1.8 s por objeto |
| Transformaciones de imagen de Supabase | **NO disponibles en este proyecto** (el `transform` se ignora y sirve el original; verificado) |
| Feed | bloqueaba el render esperando TODAS las firmas; sin caché local: pantalla de esqueletos hasta que el servidor respondiera |
| Videos del muro | un reproductor por video visible, descargando buffer sin que nadie pulsara play; sin posters (rectángulos negros) |
| Shorts | 30 videos + firmas para mostrar uno; sin paginación; sin posters |
| SQL del feed | 4 subconsultas correlacionadas por fila (2 de ellas COUNT donde bastaba EXISTS); paginación por OFFSET |

## 2. Arquitectura de carga tras el cambio

```text
ABRIR LA APP
  │  (ya NO hay warmUpApi: existia para despertar Render, y AWS no duerme)
  ├─ instantánea local del feed (AsyncStorage) → se pinta YA         [L2]
  ├─ firmas persistidas del arranque anterior → URLs idénticas       [L2]
  │    └─ expo-image cacheKey = ruta de Storage → disco, sin red     [L3]
  ├─ GET /posts (espera estandar + 1 reintento tras timeout)
  │    ├─ fase 1: JSON → texto + huecos exactos (width/height)
  │    └─ fase 2: firmas por lote → se funden por id
  └─ reconciliación silenciosa + instantánea actualizada

VIDEO
  poster (imagen, al instante) → tap → HLS si existe (stream_path)
                                      → si no, MP4 feed_path (720p)
                                      → si no, original (compatibilidad)
SHORTS
  páginas de 6 (cursor keyset + offset de respaldo)
  ventana de reproductores: N-1, N, N+1, N+2 (máx. 4; web N-1..N+1); el resto, posters
  buffer: activo 15 s / 12 MB; siguiente 2 s / 12 MB (2 s / 1,5 MB con el activo
  justo); demás vecinos 2 s / 1,5 MB; mínimo 0,5 s / 1 MB al arrastrar o con el
  activo justo de buffer (lib/precargaDeVideos.ts)
  precarga nativa del primer MB: solo con el activo ya reproduciendo con colchón
  expo-video useCaching para MP4 (segundo visionado sin red)
```

Capas de caché: L1 estado en memoria (zustand) · L2 metadata + firmas en
AsyncStorage · L3 disco expo-image (cacheKey estable) · L4 disco expo-video
(useCaching) · L5 CDN de Supabase · L6 Storage.

## 3. Cambios principales por área

**Móvil** — instantánea SWR del feed (`useAppStore.hydrateFeedFromCache`),
caché de firmas persistente (`services/storage.ts`), carga en dos fases y
deduplicación (`loadFeed`), `cacheKey` estable en imágenes/posters, video del
muro poster-first (el reproductor nace al pulsar play), shorts paginados con
ventana de 3 reproductores, `fuenteDeVideo` (MP4 del feed → HLS de
respaldo → original, la misma regla en toda la app), metadata y poster generados en el dispositivo al subir
(react-native-compressor: `getVideoMetaData` + `createVideoThumbnail`),
compresión de video subida a 720p/2.5 Mbps explícitos, instrumentación con
`EXPO_PUBLIC_PERFORMANCE_DEBUG=1` (`src/lib/perf.ts`).

**Backend** — migración `0021_media_metadata.sql` (medidas, duración, bytes,
poster_path, feed_path, stream_path, processing_status en `post_media` +
índice parcial del muro), API que acepta/devuelve esa metadata, derivados en
segundo plano al publicar (WebP 1080 de imágenes con Pillow; poster de video
con ffmpeg leyendo por rangos), endpoint `/media/{id}/hls/{playlist}` que
firma los segmentos por lote (el bucket sigue privado), EXISTS en liked/saved
y cursor keyset en `/posts` (offset se mantiene por compatibilidad).

**Scripts** — `scripts/procesar_media.py` (con `--dry-run`): reprocesa lo
existente donde hay CPU: posters, WebP de imágenes, MP4 720p ~2.4 Mbps con
faststart y escalera HLS 360/540/720 (segmentos .ts de 4 s, disposición
plana). Valida la duración del transcode antes de tocar la base de datos y
NUNCA sobreescribe originales (todo va a `<uid>/derived/<media_id>/…`).

**UI** — `FloatingGlassTabBar`: cápsula flotante acrílica (blur real en
iOS/web; en Android superficie translúcida sin blur a propósito:
rendimiento > adorno), tokens `glass*` en claro/oscuro, píldora activa
animada 180 ms con native driver, globo de mensajes, zona segura respetada.
Rutas intactas.

## 4. Resultados medidos

| Métrica | Antes | Después |
| --- | ---: | ---: |
| Fotos reales del muro (7) | 15.0 MB | **0.7 MB** (WebP 1080, mismas fotos, −95 %) |
| Foto de 6.1 MB (3060×4080) | 6.1 MB | 24 KB |
| Primer feed del día (Render dormido) | error a los 20 s | contenido cacheado al instante; red al despertar (warm-up + reintento) |
| Firmas al reabrir (<1 h) | 1 petición + re-descarga total | 0 peticiones, disco |
| Reproductores de video en el muro | 1 por video visible (con buffer) | 0 hasta pulsar play |
| Shorts: primera pantalla | 30 videos + firmas | 6 posts, posters primero |
| Reproductores vivos en shorts | según distancia de dibujo | máx. 3 (N−1, N, N+1) |
| Pipeline HLS | no existía | validado offline: escalera 360/540/720 correcta (vertical incluida) |

Proyección para los videos existentes al ejecutar el script (bitrate medido
10–12.5 Mbps → 2.4 Mbps a 720p): 161 MB → ~31 MB, 96 MB → ~19 MB. Con HLS, el
arranque solo necesita el primer segmento de 4 s de la calidad elegida
(~0.4–1.2 MB) en lugar de bufferizar un MP4 gigante.

No medible desde este entorno (documentado como pendiente): RAM/FPS en build
release de Android, EXPLAIN ANALYZE contra el Postgres real y los tiempos del
API con el código nuevo desplegado.

## 5. Operación — qué ejecutar y en qué orden

1. **Migración**: pegar `supabase/migrations/0021_media_metadata.sql` en el
   SQL Editor de Supabase (repetible; termina con su comprobación).
2. **Desplegar el API** (merge a `main` cuando Edson apruebe). El despliegue
   lo hace `.github/workflows/desplegar-aws.yml`, contra AWS, no Render. Las
   publicaciones nuevas generan derivados solas a partir de aquí.
3. **Reprocesar lo existente** (cualquier máquina con ffmpeg). El script lee
   la dirección del proyecto de `apps/mobile/.env` y pide la **service role
   key por teclado, oculta**: no va en ningún archivo del repositorio ni en la
   línea de comandos, donde quedaría en el historial de la consola.
   ```bash
   python scripts/procesar_media.py --dry-run
   python scripts/procesar_media.py --images
   python scripts/procesar_media.py --videos --hls
   ```
4. **App móvil**: nueva build EAS (hay dependencia nativa nueva: expo-blur) y
   publicación. La app funciona contra el API viejo y el nuevo.

## 6. Pendientes

**Por código** — nada bloqueante; ideas: reproductor de `PostDetailScreen`
con HLS explícito (hoy hereda de PostCard), prefetch de la siguiente imagen
del muro con `Image.prefetch`.

**Por infraestructura** — ejecutar el script de reproceso (necesita la service
role key); verificar el endpoint HLS con un video real transcodificado.

### Hallazgo colateral (2026-08-20): `SUPABASE_SERVICE_ROLE_KEY` faltaba en Render

Al configurarla para el procesado de media se descubrió que **nunca había
estado puesta**. Consecuencia anterior a este trabajo: `delete_user_files`
(borrado de cuenta) salía por su rama de "no configurado", registraba un aviso
en el log y **no borraba nada de Storage**. La política de privacidad promete
que esos archivos se eliminan.

Comprobación hecha comparando las carpetas de los buckets contra la tabla
`profiles`: **un único archivo huérfano**, `post-media/7d00ee95-f3a6-4a45-9564-0ca782cef755/1784580768207-e6y8ogml.jpg`
(0.16 MB, 2026-07-20). Verificado que es real y no un falso positivo por RLS:
no existe el perfil, no hay publicaciones de ese autor y ninguna fila de
`post_media` lo referencia. Los buckets `avatars` y `course-media` están
limpios.

Queda **borrarlo a mano** desde Storage en el panel de Supabase. Con la
variable ya configurada, los borrados de cuenta futuros sí limpian solos.

**Por costo (decisiones de negocio, NO tomadas aquí)** —
- ~~Render de pago o keep-alive externo~~. RESUELTO de otra forma: el backend
  vive en AWS y no duerme (0,29-0,66 s medidos). Las builds del movil apuntan
  ahi desde el 27/08/2026; Render solo sigue vivo para las que ya estan
  instaladas.
- CDN de video dedicado (Cloudflare Stream ~5 USD/1000 min, Bunny Stream,
  Mux): solo si el volumen de video crece en serio; con HLS + Supabase basta
  hoy.
- Transformaciones de imagen de Supabase (plan Pro): harían innecesario el
  derivado propio de imágenes, pero el pipeline ya lo cubre gratis.
- Bucket público para los derivados HLS: quitaría la firma por segmento y
  dejaría cachear el CDN al máximo. NO se tocó ninguna política; decidirlo
  requiere aprobación expresa.

**Por producción** — medir en un Android real la build release (RAM, FPS,
arranque frío/caliente) con `EXPO_PUBLIC_PERFORMANCE_DEBUG=1`, y correr
`EXPLAIN ANALYZE` del feed contra Postgres cuando el índice parcial exista.

## 7. Medición de los videos de Inicio en teléfonos reales (noviembre 2026)

La línea base que había se midió en la **web** (primer video 3,1 s con wifi y
6,6 s con 4G; deslizar al siguiente 0,9 s y 13,5 s). Del iPhone y del Android
no había ningún número. Desde la migración `0115` y la rama
`feature/medicion-video-en-telefono`, cada arranque de la app manda un lote
pequeño con lo que tardó cada paso. Funciona en las builds normales, no solo
con `EXPO_PUBLIC_PERFORMANCE_DEBUG=1`, que sigue igual que antes y solo escribe
en la consola.

### Qué se mide

Todo en ms y sin datos de persona: ni usuario, ni publicación, ni texto, ni IP.
`sesion` es un número al azar por arranque.

| Tramo | Qué es |
|---|---|
| `feed_pedido` | Desde que arrancó el JS hasta que Inicio pide la primera página |
| `feed_respuesta` | … hasta que responde el feed (recomendador o cronológico) |
| `urls_firmadas` | … hasta que están firmadas las URLs de esa página |
| `primer_fotograma` | … hasta el primer fotograma del primer video (`onFirstFrameRender`) |
| `primera_reproduccion` | … hasta que el primer video **reproduce de verdad** |
| `primer_video` / `deslizamiento` / `otro` | Por cada video que pasa a ser el activo: desde el gesto (`onScrollBeginDrag`) o desde que se activó hasta que reproduce; además, hasta el primer fotograma si se vio en ese momento, el número de esperas por falta de datos **después** de arrancar, cuánto sumaron, si era HLS o MP4 y el peso (solo si se reproduce el original: el derivado del feed no tiene un peso guardado) |

«Reproduce de verdad» es el `playingChange` de expo-video, que en iOS sale de
`timeControlStatus == .playing` y en Android de `onIsPlayingChanged` de
ExoPlayer: los dos solo son ciertos cuando hay datos y el video avanza.
`readyToPlay` llega antes de que haya imagen, y el primer fotograma se puede
pintar con el video en pausa (el vecino precargado), así que ninguno de los dos
vale para esto. Una espera es `statusChange → loading` tras haber arrancado. En
la web son los eventos `playing` y `waiting` del `<video>`.

Contexto del equipo: plataforma, versión de la app, id corto de la
actualización OTA (o `embebido`), modelo (`expo-device`) y versión del sistema.
**El tipo de red queda vacío en iPhone y Android**: saberlo exige
`@react-native-community/netinfo` o `expo-network`, que son módulos nativos
que no están en el binario publicado, y añadir uno obliga a pasar por las
tiendas. En la web sale del navegador.

### Cuándo se envía y cuánto cuesta

- Todo en memoria. Ni disco, ni estado de React, ni un render por medición.
- Como mucho 30 tramos por sesión (`TOPE_DE_EVENTOS`).
- **Un solo envío por arranque**, al pasar a segundo plano o al minuto de la
  primera medición, lo que ocurra antes. `fetch` sin esperar respuesta, con
  `keepalive`, corte a los 5 s y sin reintentos: si falla, se pierde.
- Pesa unos 435 bytes con un video, ~1,8 KB con diez y ~4,7 KB lleno.
- Se apaga con `MEDICION_ENCENDIDA = false` o con `MUESTREO` (fracción de
  arranques que se miden; hoy 1 = todos) en `src/lib/medicionDeVideo.ts`.
  También se apaga sola si falta `EXPO_PUBLIC_API_URL`.
- Lo que se mide después del envío ya no se guarda. Mide el arranque y el
  primer minuto, que es justo lo que se quiere comparar con la línea base.

Código: `apps/mobile/src/lib/medicionDeVideo.ts` (lógica, sin React Native),
`medicionDeVideoEnApp.ts` (conexión con el teléfono), y los enganches en
`VideoPlayer(.web).tsx`, `FeedVerticalDeVideos.tsx`, `useFeedDeVideos.ts`,
`fuenteDeVideos.ts` y `PostRepository.listVideos`.

### Servidor

- `POST /api/v1/telemetria/video` funciona sin sesión, igual que Inicio. Valida de forma estricta
  (campos cerrados, ms entre 0 y 120 000, textos cortos, como mucho 30 tramos,
  cuerpo de 16 KB como máximo), limita a 20 lotes por IP cada 10 min (en
  memoria del proceso, como el chat en directo) y responde **202** antes de
  escribir. La escritura va en segundo plano y, si falla, solo se registra.
- Tabla `metricas_de_video` (migración `0115`): una fila por medición. Tiene RLS
  sin políticas y `revoke` a `anon`/`authenticated`, así que solo la API la
  lee y la escribe. No tiene nada que ver con `behavior_events`, que alimenta
  al recomendador.
- **Retención: 90 días** con `select public.purgar_metricas_de_video();`. Se
  puede programar con `pg_cron` (el comando está en la cabecera de la
  migración).

### Cómo consultarlo

- Admin en la API: `GET /api/v1/admin/telemetria/video?dias=7` (1 a 90 días)
  da `n`, mediana, p75 y p90 por plataforma, tramo y almacén, cuántos no
  llegaron a reproducir y qué fracción tuvo esperas.
- **Almacén.** Cada tramo de video lleva `almacen`: `supabase` (Storage, hoy)
  o `s3` (S3 + CloudFront, spec de la opción B). Mientras convivan, el resumen
  y la vista los separan, y así se compara con números si S3 carga mejor. Un
  cliente que no lo manda cuenta como `supabase`; los hitos de carga no lo llevan.
- Desde el editor SQL de Supabase: `select * from metricas_de_video_resumen;`
  (últimos 7 días). Para cruzar por modelo o versión:
  ```sql
  select modelo, formato, count(*),
         percentile_cont(0.5) within group (order by ms) as mediana
  from metricas_de_video
  where tramo = 'deslizamiento' and plataforma = 'android'
    and creado_en > now() - interval '7 days'
  group by 1, 2 order by 3 desc;
  ```

**Cómo leerlo frente a la línea base.** La línea base del «primer video» (3,1 s
y 6,6 s) equivale a `primera_reproduccion`, que cuenta desde el arranque del
JS. «Deslizar al siguiente» (0,9 s y 13,5 s) equivale a la mediana y al p90 de
`deslizamiento.ms`. Como hoy no hay tipo de red en nativo, comparar con la
cifra de wifi o de 4G de la web se hace por percentiles (la mediana se parece
más a wifi y el p90 a una red mala), no fila a fila.

### Qué hace falta para que llegue a los teléfonos

1. **API y migración**: aplicar `0115` en Supabase y desplegar la API. El
   orden da igual: sin tabla, la API responde 202 y descarta el lote.
2. **App por EAS Update, sin pasar por las tiendas.** El cambio es solo de JS:
   `expo-device`, `expo-constants` y `expo-updates` ya iban en el binario (los
   avisos push usan `expo-device` desde julio y `expo-updates` está desde
   septiembre). `runtimeVersion` usa la política `appVersion` (hoy `1.2.4`),
   así que una actualización publicada desde este código llega a las builds
   1.2.4 de cada canal: `eas update --channel production` (tiendas) o
   `--channel preview` (APK repartido). **Cuidado:** `eas update` no lee el
   `env` de los perfiles de `eas.json`, sino el `.env` local o las variables
   del entorno de EAS. Si `EXPO_PUBLIC_API_URL` y las de Supabase no están
   ahí, la actualización sale en modo demo. Hay que comprobarlo antes de
   publicar. Las builds con otra versión (1.2.3 o anteriores) no la reciben:
   necesitan una build nueva.

## Precarga estilo TikTok y portadas sin negro (noviembre 2026)

**App (solo JS, llega por EAS Update).** `src/lib/precargaDeVideos.ts` decide
la ventana y el buffer de cada reproductor del muro de Inicio:

- Ventana N-1..N+2 en teléfonos (máximo 4 reproductores vivos); la web sigue
  con N-1..N+1 y sin perfiles de buffer.
- El activo pide 15 s / 12 MB (como antes). Los vecinos 2 s / 1,5 MB: primer
  fotograma listo, nada más. Al volverse activo, el mismo reproductor sube en
  caliente (`player.bufferOptions`), sin recrearse.
- Mientras el dedo arrastra (o la lista sigue por inercia), todos los vecinos
  menos el siguiente bajan a 0,5 s / 1 MB. Mientras el activo tiene menos de
  2 s por delante (se suelta al pasar de 5 s, o si ya está descargado entero),
  todos los vecinos bajan a ese mínimo.

**Corrección (24-11-2026, APK 88).** Había un corte al iniciar cada video al
deslizar: el primer fotograma quieto y sin sonido. Medido en el emulador con
el APK 88 y un bundle instrumentado:

- Los MP4 que sube la app de Android **no están intercalados** (todo el video
  y después todo el audio; en uno de 18 MB el primer audio está en el byte
  17,6 MB). ExoPlayer lee hasta 10 MB de video antes de saltar al audio, así
  que con el tope de 1-1,5 MB de un vecino el siguiente se quedaba en
  `loading` con 0 s reproducibles («Target buffer size reached with less than
  500ms», más de mil avisos por sesión) y, al volverse activo, tardaba
  1,2-2,7 s en arrancar con la red del PC (y hasta >12 s con la caché fría).
- Al estrenarse cada activo, TODOS los vecinos bajaban al mínimo, también el
  siguiente.

Ahora el siguiente (+1) nunca baja de 2 s / 1,5 MB y, con el activo holgado,
pide 2 s con techo de 12 MB (el tiempo manda en un MP4 normal; el techo deja
llegar al audio de uno sin intercalar). La precarga nativa del primer MB no
pide nada hasta que el activo reproduce con 3 s de colchón (o 3 s ya
reproducidos, o descargado entero), y al deslizar cancela lo que estuviera
bajando. **Pendiente de fondo (servidor):** remuxar los MP4 con
`-movflags +faststart` intercalado al subirlos y en los ya publicados; con eso
el siguiente vuelve a necesitar solo ~1 MB.

La telemetría `metricas_de_video` no cambia (mismo `inicioDeGesto` al empezar
el arrastre y mismos tramos), así que antes/después se compara con las
consultas de arriba (`primer_fotograma`, `deslizamiento`).

**API.** El poster de los videos nuevos (Supabase y S3) es el primer fotograma
no negro de los primeros 3 s (`blackframe` + `metadata`, un solo ffmpeg que se
corta en cuanto encuentra uno). Si todo es negro, respaldo en 1 s, luego 0,1 s
y luego el principio (clips de menos de 0,1 s). Código en
`comandos_de_poster` de `apps/api/app/modules/content/media_processing.py`; la
misma regla está copiada en `extrae_poster` de `scripts/procesar_media.py`.
Si el teléfono ya subió su propio poster junto al video, se respeta ese
(el servidor solo genera el que falta).

### Regenerar las portadas YA publicadas

Guion: `apps/api/scripts/regenerar_portadas.py`. Llama a las mismas funciones
de la API (`_extraer_poster`, `comandos_de_poster`, `rutas_de_derivados`,
`POSTER_MAX_NEGRO`), no a una copia, y sirve para Supabase y para S3.

Por qué no vale «borrar `poster_path` y reprocesar»:

1. La app cachea la portada por su RUTA (`cacheKey = poster_path`). Reescribir
   el mismo archivo no se vería en los teléfonos que ya la tienen en disco: la
   portada nueva tiene que ir a una ruta nueva.
2. En S3 la ruta lleva versión (`poster-v<n>.jpg`) y CloudFront la sirve como
   inmutable. La versión sale del `poster_path` actual; si se vacía, vuelve a
   `v1` y pisaría un archivo que CloudFront ya tiene en caché.

Qué hace con cada video:

- **Rutas nuevas.** Supabase: `<dueño>/derived/<media_id>/poster-v2.jpg` (v3,
  v4… si se repite). S3: `videos/<uid>/<media_id>/poster-v<n+1>.jpg`. El
  original solo se LEE (por URL temporal, unos cientos de KB por rangos).
- **La base** solo cambia `post_media.poster_path`, con «compara y cambia»: si
  la fila cambió entre la lectura y la escritura (se reprocesó, se editó, se
  borró) no se pisa y queda como `conflicto`.
- **Excluye** publicaciones borradas, datos E2E (ids `e2e…`, autores o textos
  que terminan en « Prueba») y filas en `pending`/`processing`
  (`process_media` reescribiría la ruta vieja al terminar).
- **No empeora**: si la portada nueva también es negra (un video oscuro de
  verdad, o un diseño de texto blanco sobre negro) y la vieja se podía leer,
  no la cambia (`saltado_nueva_tambien_negra`).
- **Respaldo en S3.** La limpieza diaria borra los `poster-v<n>` que la fila ya
  no nombra en cuanto tienen 7 días de ESCRITOS, o sea, la vieja en la primera
  pasada. Antes de cambiar la fila se copia a
  `videos/<uid>/<media_id>/respaldo-portada/`, que la limpieza no toca. En
  Supabase la vieja se queda donde estaba.
- **Registro** JSONL (por defecto
  `~/.local/share/zeta/regenerar_portadas/registro.jsonl`): una línea por paso
  con `ref_vieja`, `ref_nueva`, `respaldo` y el % de negro de cada una.
  Reanudar salta lo que el registro da por `aplicado`; cortarlo y relanzarlo
  sigue donde iba. Guardarlo: es la vuelta atrás.


Credenciales: las de la API, leídas del secreto `zexcelencia/produccion/api`
con el perfil `prod` (DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY;
nunca se imprimen). El bucket no es secreto. Se corre desde `apps/api` con su
entorno (`uv venv .venv && uv pip install -r requirements.txt`) y ffmpeg en el
PATH:

```bash
cd apps/api
P="--secreto-aws zexcelencia/produccion/api --perfil-aws prod \
   --bucket-s3 zexcelencia-medios-produccion-302277511407"
.venv/bin/python scripts/regenerar_portadas.py $P                  # simulacro (por defecto)
.venv/bin/python scripts/regenerar_portadas.py $P --guardar-muestras /tmp/portadas  # ver vieja/nueva
.venv/bin/python scripts/regenerar_portadas.py $P --aplicar --solo-negras --limite 1
.venv/bin/python scripts/regenerar_portadas.py $P --aplicar --solo-negras
.venv/bin/python scripts/regenerar_portadas.py $P --aplicar        # todas, si se quiere
```

El simulacro solo lee: baja las portadas viejas (unos KB) para medir cuáles
son negras y prueba la extracción en local en `--muestra` videos (5 por
defecto) para estimar tiempo y tráfico. `--solo-negras` toma las negras, las
que faltan y las ilegibles (en la app se ven igual). `--informe x.csv` deja el
detalle por video.

**Revertir**: `... --revertir` lista lo que haría; `... --revertir --aplicar`
devuelve cada fila a `ref_vieja` (también con «compara y cambia»: si alguien
la cambió después, no la toca) y, en S3, repone la vieja desde el respaldo si
la limpieza ya la borró. `--media-id <uuid>` limita a un medio. Los teléfonos
que ya tenían la vieja en caché la vuelven a usar sin descargar nada.

Simulacro en producción (23/11/2026): 16 videos, 5 de publicaciones borradas,
ningún E2E; 11 candidatos (5 Supabase, 6 S3). Portadas viejas negras: 3 (2 en
S3, la misma imagen de un degradado oscuro, que pasa a un fotograma gris; 1 en
Supabase que es texto blanco sobre negro y que el guardarraíl deja como está).
Estimación de `--aplicar` completo: ~10 s y ~12 MB de tráfico.


## Latencia celular → API del feed (noviembre 2026)

**Lo medido** (`metricas_de_video`, iPhone, 11 arranques del 20 y 21/11; web,
14). Los hitos cuentan desde que arranca el JS, así que `feed_respuesta`
(p50 4,4 s) suma dos cosas distintas:

| Tramo | iPhone | Web |
|---|---|---|
| Arranque → Inicio pide el feed (`feed_pedido`) | 55–63 ms en 5 arranques; 3,7–4,4 s en 4; 1,5 s en 1; 27 s en 1 (incluye iniciar sesión a mano) | 40 ms o 0,6–1,2 s (fuentes Inter) |
| Pide → responde (`feed_respuesta − feed_pedido`) | 0,44–0,86 s, mediana ~0,6 s | 0,19–0,61 s, mediana ~0,45 s |
| Firmas (`urls_firmadas − feed_respuesta`) | 1–2 ms (S3 ya viene firmado por la API) | 0–0,86 s (Supabase) |

Desde Lima (curl, misma API): DNS+TCP+TLS a CloudFront ~0,16 s (POP MIA50),
la API responde en ~0,15 s; `/posts` 17 KB y `/recommendations/content` 6 KB
tardan lo mismo (~0,32 s en caliente). Sin reintentos ni Render en el camino
(`EXPO_PUBLIC_API_URL` de los tres perfiles es la de CloudFront).

**Conclusión.** La red no es el cuello: el viaje del celular es ~0,15 s más
lento que la web, no 4 s. Lo que pesa es que la petición salía TARDE (cuando
Inicio se montaba) y EN FILA detrás de todo el arranque.

**Arreglo** (`feed/precargaDeInicio.ts`, solo JS, llega por EAS Update): en
cuanto el arranque sabe si hay sesión (`useAuthStore.bootstrap`, lectura local)
pide ya la primera página de «Para ti» —recomendador con sesión, cronológico
sin ella— e Inicio la recoge al montarse. Se entrega una vez, caduca a los
60 s, se descarta si cambia la cuenta o se responde el cuestionario, y si falló
se pide de nuevo. Solo en el teléfono (en la web se entra mucho por enlace
directo).

**Cómo verificarlo.** Filtrar por el `build` del OTA nuevo y mirar
`feed_respuesta − feed_pedido` por sesión: en los arranques lentos debería
bajar de ~0,6 s a casi 0 (la respuesta ya está cuando Inicio la pide).

**Pendiente.** Los 3,7–4,4 s ANTES de `feed_pedido` siguen sin explicar con
datos: la telemetría no tiene hitos intermedios del arranque (tienda hidratada,
sesión resuelta, Inicio montado). El iPhone 14 de las pruebas no tenía sesión
(no aparece en `auth.sessions` ni renovó token esos días), así que no es la
renovación del token. Añadir esos hitos exige ampliar el `check` de `tramo`
(migración) y `Hitos` en la API (que rechaza campos desconocidos: desplegar la
API ANTES que la app).

## MP4 intercalados y firmas HLS por ventana (noviembre 2026)

**Medido el 24/11/2026.** Los MP4 que comprime la app en Android (MediaMuxer)
salen SIN intercalar: todo el video primero y todo el audio al final (un MP4
de 18,8 MB tenía su primer paquete de audio en el byte 17,6 MB). ExoPlayer
necesita audio y video del mismo instante para arrancar, así que se bajaba
casi el archivo entero. Los buffers grandes del móvil (#62/#64) lo tapaban;
la causa es el archivo.

**Remux sin recodificar** (`apps/api/app/modules/content/remux.py`). Al
procesar un video que NO tiene `feed_path` ni lo va a tener (lo de la app, que
ya llega a ~2,5 Mbps), se mide el original con ffprobe sobre su URL firmada
(unos pocos rangos: el primer paquete de cada pista y el orden de los
bloques). Si está sin intercalar o con el índice al final, se baja, se hace
`ffmpeg -c copy -movflags +faststart` y el resultado se sube como derivado
NUEVO (`<uid>/derived/<id>/feed-remux.mp4` en Supabase,
`videos/<uid>/<id>/feed-remux-v<n>.mp4` en S3) anotado en `feed_path`. El
original no se toca; rollback = borrar la referencia. Costo medido (19 MB,
60 s): 0,12 s de CPU, 57 MB de memoria. Va en el mismo semáforo de un video a
la vez. Bandera `VIDEO_REMUX_ENABLED` (encendida; `false` = como antes).
El `feed-720` recodificado y las calidades 480/560 ya salían intercaladas.

Relleno de lo publicado (dentro del contenedor):

```bash
docker exec renaser-api nice -n 19 python -m app.modules.content.rellenar_remux            # en seco: lista
docker exec renaser-api nice -n 19 python -m app.modules.content.rellenar_remux --variantes # + calidades S3
docker exec renaser-api nice -n 19 python -m app.modules.content.rellenar_remux --aplicar
```

**Firmas HLS de Supabase por ventana** (`content/hls_supabase.py`). Cada
pedido de lista refirmaba los segmentos con una hora de emisión nueva, y la
firma es parte de la clave de caché del CDN de Supabase: el primer segmento
daba siempre `MISS` (1,1 s al primer byte contra 0,13 s con acierto). Ahora
la lista firmada se guarda en memoria por ventana de 30 min (firma hasta el
final de la ventana + 1 h) y se entrega idéntica a todos; sale con
`Cache-Control: public, max-age<=300` sin cruzar la ventana. CloudFront no la
guardaba porque todo el frente usa CachingDisabled: la pila 02 añade un
comportamiento `/api/v1/media/*/hls/*` con su propia política (clave = ruta +
query, sin cabeceras). Los HLS de S3 siguen `private` (predicado en cada
pedido) y sus segmentos ya iban firmados por ventana.

## Pool de tres reproductores en el muro (diciembre 2026)

**Por qué.** Antes cada tarjeta del muro creaba su reproductor al montarse, en la ventana N−1..N+2. Medido en el emulador, eran 12-14 ExoPlayer creados y liberados por pasada, con errores `NO_MEMORY` del decodificador. Ese coste caía justo en el momento del gesto.

**Qué hace.** Hay tres reproductores fijos: anterior, actual y siguiente.
- Viven fuera de las celdas, en `hooks/usePoolDeReproductores.ts`, y los reparte `components/VideoDelPool.tsx`.
- Al deslizar no se crea ninguno: `rotarPool` (`lib/poolDeReproductores.ts`) decide qué ranura queda libre, y esa ranura carga al nuevo vecino con `replaceAsync`.
- El siguiente y el anterior esperan pausados en su primer cuadro, con el póster encima hasta `onFirstFrameRender`.
- Fuera de N−1..N+1 solo se muestra el póster.
- El feed que no se ve no tiene ningún reproductor: el motor solo se monta en el feed activo.

**Arranque al soltar.**
- La página se decide al levantar el dedo: por el desplazamiento o, si no basta, por el primer movimiento de la lista después de soltar. La velocidad que manda Android no sirve, porque llega redondeada y muchas veces en 0.
- `activarYa` da el `play()` en ese mismo evento.
- La página asentada (`onMomentumScrollEnd` / `onViewableItemsChanged`) es la que manda. Si no coincide con la adelantada, `asentar` para lo adelantado, pone el video correcto y la medición descarta el tramo falso (`descartarActivo`).

**Paginado en Android (solo con el pool).** Se usa `snapToInterval` + `disableIntervalMomentum`. Con `pagingEnabled` a secas, un gesto corto rebotaba al mismo video, porque Android solo avanza si la *predicción* del lanzamiento cruza media página.

**Bandera:** `FEATURE_POOL_DE_REPRODUCTORES` en `src/config/features.ts`.
- Funciona en Android. En iOS solo se enciende en el canal `preview` (perfil `testflight` de `eas.json`, distribuido por TestFlight) para validarlo en un iPhone: en expo-video 3.0.16 `replaceAsync(null)` no cancela una carga en curso. En `production` de iOS sigue apagado hasta cambiar el código.
- `MODO_DEL_POOL = 'solo-preview'` la enciende únicamente en los binarios del canal `preview`, leído con `expo-updates`.
- En `production` solo la enciende `MODO_DEL_POOL = 'encendido'`. Ninguna variable de entorno puede encenderla ahí.
- `EXPO_PUBLIC_POOL_DE_REPRODUCTORES=off` la apaga por OTA. Con `on` solo se enciende en `__DEV__` o en un build local sin canal.

**Rollback.** Publicar una OTA con `MODO_DEL_POOL = 'apagado'`, o con la variable en `off`. El muro vuelve al `VideoPlayer` por celda, que no se ha tocado.

**Medido en el emulador** (gestos `adb` de 100 ms, telemetría `deslizamiento`):

| | Mediana | p95 |
|---|---|---|
| Antes | 0,83-0,94 s | 1,3-1,4 s |
| Con el pool | 0,26-0,28 s | 0,41-0,54 s |

- Falta la medición en un teléfono real del canal `preview`.
- Al graduar la bandera hay que borrar la ruta antigua: la rama `VideoPlayer` de `ShortVideoItem`, `enVentanaDePrecarga`, `VECINOS_ADELANTE` y las props `preload`/`distanciaAlActivo`.
