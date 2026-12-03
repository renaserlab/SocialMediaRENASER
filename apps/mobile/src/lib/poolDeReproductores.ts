/**
 * Las reglas del POOL DE REPRODUCTORES del muro de Inicio.
 *
 * POR QUE EXISTE. Hasta ahora cada tarjeta del muro creaba su reproductor al
 * montarse (`useVideoPlayer` dentro de la celda). Al deslizar se destruia uno
 * y se creaba otro, y en el emulador se contaron 7 u 8 reproductores nuevos
 * por pasada; una vez el decodificador por hardware fallo con
 * `allocateDecoderId failed NO_MEMORY`. Crear un reproductor cuesta: hilos,
 * decodificador, superficie y la carga inicial del MP4. Ese coste caia justo
 * en el momento del gesto.
 *
 * LA IDEA (la de TikTok). Tres reproductores fijos que viven FUERA de las
 * celdas: anterior, actual y siguiente. Al deslizar no se crea ninguno: se
 * rotan los papeles y el que quedo libre carga al nuevo vecino con
 * `replaceAsync`. El siguiente y el anterior esperan PAUSADOS en su primer
 * fotograma, asi que arrancar es solo `play()`.
 *
 * ESTE FICHERO NO IMPORTA NADA, a proposito: la logica se prueba con Node
 * (`poolDeReproductores.test.mts`) sin React Native ni expo-video. Lo que toca
 * el telefono vive en `hooks/usePoolDeReproductores.ts`.
 */

/** Cuantos reproductores tiene el pool. Nunca cambia, sea cual sea el feed. */
export const TAMANO_DEL_POOL = 3;

/** Lo minimo de un video del feed que el pool necesita saber. */
export type VideoParaElPool = {
  id: string;
  /** URL que se reproduce. Sin ella no hay nada que cargar. */
  uri?: string;
};

/**
 * Lo que tiene cargado cada ranura del pool.
 *
 * `id` y `uri` juntos: si la URL de un video cambia (se renueva la firma de
 * S3), lo cargado ya no sirve y hay que volver a cargarlo aunque el id sea el
 * mismo.
 *
 * `enVentana` dice si la ranura pertenece a una tarjeta que se ve ahora (la
 * actual o una vecina). Una ranura fuera de la ventana conserva lo que tenia
 * —por si se vuelve a ese video— pero ninguna celda la pinta.
 */
export type Ranura = {
  id: string | null;
  uri: string | null;
  /** Posicion en la lista del video cargado, la ultima vez que se supo. */
  indice: number | null;
  enVentana: boolean;
};

export const RANURA_VACIA: Ranura = { id: null, uri: null, indice: null, enVentana: false };

/** Un pool recien creado: tres ranuras sin nada. */
export function poolVacio(): Ranura[] {
  return Array.from({ length: TAMANO_DEL_POOL }, () => ({ ...RANURA_VACIA }));
}

/**
 * Los indices que deben tener reproductor estando en `indiceActivo`, en orden
 * de PRIORIDAD de carga: el actual, el siguiente (a donde va casi siempre el
 * dedo) y el anterior. Lo que cae fuera de la lista no se pide.
 */
export function ventanaDelPool(indiceActivo: number, total: number): number[] {
  if (!Number.isInteger(indiceActivo) || indiceActivo < 0 || total <= 0 || indiceActivo >= total) return [];
  return [indiceActivo, indiceActivo + 1, indiceActivo - 1].filter((i) => i >= 0 && i < total);
}

export type ResultadoDeRotacion = {
  ranuras: Ranura[];
  /**
   * Ranuras que tienen que cargar un video nuevo, en orden de prioridad (la
   * del actual primero). Las demas conservan lo que tenian: no se toca nada.
   */
  cargar: number[];
};

/**
 * Reparte la ventana entre las tres ranuras tocando lo minimo.
 *
 * 1. Un video que ya esta cargado en alguna ranura se queda en ELLA: ni se
 *    mueve ni se recarga. Es lo que hace que deslizar uno solo cambie UNA
 *    ranura (la que se queda atras).
 * 2. Lo que falta se carga en una ranura libre, por este orden de preferencia:
 *    la que tenia ese mismo video con otra URL (se renovo la firma), una
 *    vacia, y si no la que tenga el video MAS LEJANO al actual (el que menos
 *    probabilidades tiene de volver a verse).
 *
 * Funciona igual con saltos de mas de una posicion (se recarga lo que haga
 * falta, hasta las tres) y al final o al principio de la lista (sobra una
 * ranura y se queda fuera de la ventana, con lo que tuviera).
 */
export function rotarPool(
  anteriores: readonly Ranura[],
  videos: readonly VideoParaElPool[],
  indiceActivo: number,
): ResultadoDeRotacion {
  const ranuras: Ranura[] = Array.from({ length: TAMANO_DEL_POOL }, (_, i) => ({
    ...(anteriores[i] ?? RANURA_VACIA),
    enVentana: false,
  }));
  const deseados = ventanaDelPool(indiceActivo, videos.length)
    .map((indice) => ({ indice, video: videos[indice] }))
    .filter((d): d is { indice: number; video: VideoParaElPool & { uri: string } } =>
      Boolean(d.video && d.video.id && d.video.uri),
    );

  const pendientes: typeof deseados = [];
  for (const d of deseados) {
    const ya = ranuras.findIndex((r) => !r.enVentana && r.id === d.video.id && r.uri === d.video.uri);
    if (ya >= 0) {
      // La lista pudo moverse (se descarto un video): se actualiza la posicion.
      ranuras[ya] = { ...(ranuras[ya] ?? RANURA_VACIA), indice: d.indice, enVentana: true };
    } else {
      pendientes.push(d);
    }
  }

  const cargar: number[] = [];
  for (const d of pendientes) {
    const libre = elegirRanuraLibre(ranuras, d.video.id, indiceActivo);
    if (libre < 0) break; // No puede pasar con 3 ranuras y 3 deseados, pero no se fuerza.
    ranuras[libre] = { id: d.video.id, uri: d.video.uri, indice: d.indice, enVentana: true };
    cargar.push(libre);
  }
  return { ranuras, cargar };
}

function elegirRanuraLibre(ranuras: readonly Ranura[], id: string, indiceActivo: number): number {
  const libres = ranuras.map((r, i) => ({ r, i })).filter(({ r }) => !r.enVentana);
  if (libres.length === 0) return -1;
  const mismoVideo = libres.find(({ r }) => r.id === id);
  if (mismoVideo) return mismoVideo.i;
  const vacia = libres.find(({ r }) => r.id === null);
  if (vacia) return vacia.i;
  let mejor = libres[0]!;
  for (const candidata of libres) {
    if (distancia(candidata.r, indiceActivo) > distancia(mejor.r, indiceActivo)) mejor = candidata;
  }
  return mejor.i;
}

function distancia(r: Ranura, indiceActivo: number): number {
  return r.indice === null ? Number.POSITIVE_INFINITY : Math.abs(r.indice - indiceActivo);
}

/** La ranura que pinta el video `id` con la URL `uri`, o -1 si no tiene. */
export function ranuraDe(ranuras: readonly Ranura[], id: string, uri: string | undefined): number {
  if (!uri) return -1;
  return ranuras.findIndex((r) => r.enVentana && r.id === id && r.uri === uri);
}

/** Que papel tiene una ranura respecto al actual: 0, 1 (siguiente) o -1. */
export function papelDe(ranura: Ranura, indiceActivo: number): number | null {
  if (!ranura.enVentana || ranura.indice === null) return null;
  return ranura.indice - indiceActivo;
}

/**
 * A que pagina va la lista al soltar el dedo, si ya se sabe.
 *
 * POR QUE ADIVINARLO. Hasta ahora el video nuevo solo se daba por «activo»
 * cuando la lista ya se habia detenido y lo veia al 80 % (`onViewableItemsChanged`):
 * todo el recorrido de la animacion de ajuste se sumaba al tiempo de arranque.
 * Con la pagina decidida al soltar, el `play()` sale mientras la lista todavia
 * se esta colocando, que es como se siente TikTok.
 *
 * NO SE USA LA VELOCIDAD del evento. Medido en el emulador: Android la manda
 * redondeada y a menudo en 0 aunque la lista si lance, y su signo no significa
 * lo mismo que en iOS (el dedo frente al contenido). Lo que no engaña es el
 * desplazamiento:
 *
 *  - mas de media pagina movida: va a esa pagina;
 *  - casi nada movido (un toque): se queda;
 *  - entre medias depende del lanzamiento, que aqui no se sabe: `null`, y lo
 *    decide `paginaTrasElPrimerMovimiento` con el siguiente evento de scroll.
 *
 * Nunca mas de una pagina ni fuera de la lista. Si se equivocara, el indice lo
 * corrige `onViewableItemsChanged` al detenerse: lo peor que pasa es lo de antes.
 */
export function paginaAlSoltar({
  desplazamiento,
  altoDePagina,
  indiceActivo,
  total,
}: {
  desplazamiento: number;
  altoDePagina: number;
  indiceActivo: number;
  total: number;
}): number | null {
  if (!(altoDePagina > 0) || total <= 0 || !Number.isFinite(desplazamiento)) return indiceActivo;
  const relativo = desplazamiento / altoDePagina - indiceActivo;
  if (Math.abs(relativo) < MOVIMIENTO_MINIMO) return indiceActivo;
  if (Math.abs(relativo) >= 0.5) return acotar(indiceActivo + Math.sign(relativo), total);
  return null;
}

/**
 * La pagina de destino segun hacia donde se mueve la lista justo despues de
 * soltar. Con paginado, la lista va directa a su pagina de destino: si sigue
 * alejandose del actual, va a la vecina en esa direccion; si vuelve, se queda.
 * Devuelve `null` mientras no se haya movido lo bastante para saberlo.
 */
export function paginaTrasElPrimerMovimiento({
  alSoltar,
  ahora,
  altoDePagina,
  indiceActivo,
  total,
}: {
  /** Desplazamiento de la lista al soltar el dedo. */
  alSoltar: number;
  /** Desplazamiento en este evento de scroll. */
  ahora: number;
  altoDePagina: number;
  indiceActivo: number;
  total: number;
}): number | null {
  if (!(altoDePagina > 0) || total <= 0 || !Number.isFinite(alSoltar) || !Number.isFinite(ahora)) return null;
  const movimiento = ahora - alSoltar;
  if (Math.abs(movimiento) < MOVIMIENTO_PARA_DECIDIR) return null;
  const relativo = alSoltar / altoDePagina - indiceActivo;
  if (Math.sign(movimiento) === Math.sign(relativo)) return acotar(indiceActivo + Math.sign(relativo), total);
  return indiceActivo;
}

function acotar(indice: number, total: number): number {
  return Math.min(Math.max(indice, 0), total - 1);
}

/** Menos de esto de pagina movida es un toque, no un deslizamiento. */
export const MOVIMIENTO_MINIMO = 0.04;
/** Puntos que tiene que moverse la lista tras soltar para leer su direccion. */
export const MOVIMIENTO_PARA_DECIDIR = 2;

/**
 * Que hacer cuando la lista dice cual es el video de verdad.
 *
 * La pagina adelantada al soltar (`paginaAlSoltar`) es una apuesta para ganar
 * tiempo; la que manda es la ASENTADA (`onMomentumScrollEnd` o
 * `onViewableItemsChanged`). Si no coinciden —se arrastro mas de media pagina
 * y se lanzo hacia atras—, el video adelantado sono sin llegar a verse: hay
 * que pararlo, poner el de verdad y no dejar en la medicion un deslizamiento
 * que no ocurrio.
 *
 * - `cambiar`: el actual del pool no es el asentado.
 * - `descartarMedicion`: el actual era una apuesta fallida; su tramo se tira.
 */
export function reconciliarAlAsentar({
  actual,
  adelantado,
  asentado,
}: {
  /** Id del actual del pool. */
  actual: string | null;
  /** El actual se puso por adelantado y la lista aun no lo habia confirmado. */
  adelantado: boolean;
  /** Id del video en la pagina asentada. */
  asentado: string | null;
}): { cambiar: boolean; descartarMedicion: boolean } {
  if (asentado === null || asentado === actual) return { cambiar: false, descartarMedicion: false };
  return { cambiar: true, descartarMedicion: adelantado && actual !== null };
}

/** Como se enciende el pool. */
export type ModoDelPool = 'apagado' | 'solo-preview' | 'encendido';

/**
 * ¿Va el pool encendido en esta app?
 *
 * - En la web nunca: el reproductor es un `<video>` y se queda como esta.
 * - En iOS SOLO en el canal `preview` (el build de TestFlight), para probarlo
 *   en un iPhone antes de abrirlo a la gente: en expo-video 3.0.16
 *   `replaceAsync(null)` no cancela una carga en curso (`VideoPlayer.swift`)
 *   y un video podria seguir cargando en una ranura ya vaciada. En
 *   `production` de iOS no lo enciende ni el `modo`: abrirlo alli es un cambio
 *   de codigo, despues de validarlo en el iPhone.
 * - En el canal `production` SOLO lo enciende el codigo (`modo: 'encendido'`).
 *   Ninguna variable de entorno puede: un `eas update` lanzado desde una
 *   carpeta con un `.env` de pruebas no debe cambiar lo que ve la gente.
 * - `EXPO_PUBLIC_POOL_DE_REPRODUCTORES=off` lo apaga siempre: el interruptor de
 *   emergencia, que viaja por OTA.
 * - `on` solo vale para probar: en desarrollo (`__DEV__`) o en un binario sin
 *   canal (un build local). En `preview` o `production` se ignora.
 * - Si no, el `modo` del codigo: `solo-preview` lo enciende solo en los
 *   binarios del canal `preview`.
 */
export function poolEncendido({
  modo,
  entorno,
  canal,
  plataforma,
  desarrollo,
}: {
  modo: ModoDelPool;
  entorno: string | undefined;
  canal: string | null | undefined;
  plataforma: string;
  /** `__DEV__`: bundle de desarrollo servido por Metro. */
  desarrollo: boolean;
}): boolean {
  if (plataforma !== 'android' && plataforma !== 'ios') return false;
  const valor = (entorno ?? '').trim().toLowerCase();
  if (valor === 'off') return false;
  if (plataforma === 'ios') return canal === 'preview' && modo !== 'apagado';
  if (canal === 'production') return modo === 'encendido';
  if (valor === 'on' && (desarrollo || !canal)) return true;
  if (modo === 'encendido') return true;
  if (modo === 'solo-preview') return canal === 'preview';
  return false;
}
