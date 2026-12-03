/**
 * La regla de que fuente se reproduce, sin React Native.
 *
 * Vive aparte para poder probarla en Node (`elegirFuenteDeVideo.test.mts`):
 * `videoSource.ts` importa `Platform`, que no carga fuera de la app. La app
 * NO llama a esta funcion directamente: usa `fuenteDeVideo` de
 * `videoSource.ts`, que le pone la plataforma y la memoria de calidad.
 *
 * La regla no cambia con los videos en S3 (opcion B): el mapper ya deja en
 * `streamUrl`/`mediaUrl`/`mediaPath` lo que firmo la API, asi que aqui solo
 * se elige cual usar, igual que con Supabase.
 */
import type { VarianteDeVideo } from './elegirVariante.ts';

/** Lo que hace falta de una publicacion para elegir su fuente. */
export type PublicacionConVideo = {
  streamUrl?: string;
  mediaUrl?: string;
  /** Ruta en Storage/S3 de `mediaUrl`; dice si es el MP4 del feed. */
  mediaPath?: string;
  variantes?: readonly VarianteDeVideo[];
};

export type FuenteDeVideo = { uri: string; isStream: boolean; alto?: number };

/**
 * ¿Es `ruta` el MP4 derivado para el feed (`…/derived/<id>/feed.mp4` en
 * Supabase, `…/feed-720-v1.mp4` en S3)? Esos los genera el pipeline con
 * `+faststart` y audio intercalado; el original subido no siempre lo esta.
 */
export function esMp4DelFeed(ruta: string | null | undefined): boolean {
  if (!ruta) return false;
  const sinQuery = ruta.split('?')[0] ?? ruta;
  return /(^|\/)feed[^/]*\.mp4$/i.test(sinQuery);
}

/**
 * Cadena de eleccion, de mejor a peor:
 *
 *   1. Una de las `variantes` (480/560/720), si la API las manda (bandera
 *      apagada de fabrica): la que diga `elegir`, una vez por video (ver
 *      `elegirVariante.ts`). Tambien son MP4 del pipeline.
 *   2. El MP4 del feed (`esMp4DelFeed`), en nativo y en web.
 *   3. HLS, solo en nativo y solo como RESPALDO, cuando no hay MP4 del feed:
 *      el original subido puede no tener el `moov` delante ni el audio
 *      intercalado, y ahi el HLS arranca mejor. El <video> del navegador no
 *      reproduce HLS salvo en Safari, por eso la web nunca lo usa.
 *   4. `mediaUrl` tal cual (el original), ultimo recurso.
 *
 * POR QUE EL MP4 ANTES QUE EL HLS (medido el 24/11/2026 con el video
 * «landing» de Darren Supa). Arrancar un HLS de Supabase son tres viajes
 * encadenados: la lista maestra (0,45-0,8 s, la firma la API), la de la
 * calidad (0,6 s) y el primer segmento, que casi siempre falla la cache del
 * CDN porque cada lista trae firmas nuevas (1,1-1,2 s al primer byte). Y
 * ExoPlayer empieza en 360p y salta a 720p segundos despues: borroso y luego
 * nitido. El MP4 del feed da su primer mega en 0,2 s en un solo pedido y SI
 * entra en la cache de disco de expo-video, que el HLS no tiene en iOS.
 * En el muro arrancaba en 0,87 s; la pagina de detalle, que seguia con HLS,
 * tardaba 5,2 s con el mismo video. Por eso la regla es una sola para toda
 * la app. Lo que se pierde es la calidad adaptativa en una red muy mala; el
 * MP4 del feed esta acotado a 720p justamente para eso.
 *
 * `isStream` decide si conviene la cache de disco de expo-video: para MP4 si;
 * para HLS no (no esta soportada en iOS y los segmentos ya son incrementales).
 */
export function elegirFuenteDeVideo(
  post: PublicacionConVideo,
  esNativo: boolean,
  elegir?: (variantes: readonly VarianteDeVideo[]) => VarianteDeVideo | null,
): FuenteDeVideo | null {
  if (post.variantes && post.variantes.length > 0 && elegir) {
    const variante = elegir(post.variantes);
    if (variante) return { uri: variante.url, isStream: false, alto: variante.alto };
  }
  if (post.mediaUrl && esMp4DelFeed(post.mediaPath)) {
    return { uri: post.mediaUrl, isStream: false };
  }
  if (post.streamUrl && esNativo) {
    return { uri: post.streamUrl, isStream: true };
  }
  if (post.mediaUrl) return { uri: post.mediaUrl, isStream: false };
  return null;
}
