import { Platform } from 'react-native';

import {
  elegirFuenteDeVideo,
  type FuenteDeVideo,
  type PublicacionConVideo,
} from '@/lib/elegirFuenteDeVideo';
import { crearMemoriaDeCalidad } from '@/lib/elegirVariante';
import { medicionDeRedActual } from '@/lib/medidorDeRed';

/**
 * La calidad elegida para cada video en esta sesion: una vez por video,
 * aunque la lista se vuelva a armar al renovar las firmas.
 */
const memoriaDeCalidad = crearMemoriaDeCalidad();

/**
 * La fuente con la que se reproduce el video de una publicacion, en TODA la
 * app: muro, tarjetas, detalle, guardados, hashtags, circulos.
 *
 * Primero el MP4 del feed; HLS solo si no lo hay. La regla y el porque viven
 * en `elegirFuenteDeVideo`; aqui solo se le pone la plataforma y la memoria
 * de calidad, que no cargan en Node.
 */
export function fuenteDeVideo(post: PublicacionConVideo & { id?: string }): FuenteDeVideo | null {
  return elegirFuenteDeVideo(post, Platform.OS !== 'web', (variantes) =>
    memoriaDeCalidad.elegir(post.id, variantes, medicionDeRedActual()),
  );
}
