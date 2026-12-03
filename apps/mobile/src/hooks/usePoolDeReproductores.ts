import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useVideoPlayer, type VideoPlayer, type VideoSource } from 'expo-video';

import { medicionDeVideo } from '@/lib/medicionDeVideoEnApp';
import {
  papelDe,
  poolVacio,
  ranuraDe,
  rotarPool,
  type Ranura,
} from '@/lib/poolDeReproductores';
import {
  BUFFER_VECINO,
  perfilDeBuffer,
  type CoordinadorDePrecarga,
  type PerfilDeBuffer,
} from '@/lib/precargaDeVideos';

/** Lo que el pool necesita de cada video del muro. */
export type VideoDelMuro = {
  id: string;
  uri?: string;
  /** HLS: sin cache de disco (no la soporta en iOS). */
  isStream?: boolean;
  bytes?: number;
  almacen?: 'supabase' | 's3';
};

/** Cada cuantos segundos avisa el reproductor de por donde va (barra y buffer). */
const INTERVALO_DE_AVANCE_S = 0.25;

/**
 * Lo que ven las celdas del pool. Es un objeto ESTABLE con oyentes, fuera del
 * estado de React: al rotar solo se redibujan las celdas cuya ranura cambia
 * (con `useSyncExternalStore`), no la lista entera ni el muro.
 */
export type PoolDeReproductores = {
  suscribir: (oyente: () => void) => () => void;
  /** Foto inmutable de las ranuras: cambia de identidad solo al rotar. */
  ranuras: () => readonly Ranura[];
  /** Id del video actual, o null con el muro apagado. */
  idActivo: () => string | null;
  reproductor: (ranura: number) => VideoPlayer;
  /** La celda ya pinto el primer fotograma de `id` (va a la medicion). */
  primerFotograma: (id: string) => void;
  /**
   * El muro ya sabe a que pagina va (al soltar el dedo): el video de ese
   * indice, si ya esta cargado, pasa a ser el actual AHORA, sin esperar al
   * render de React. El `play()` sale en este mismo evento. Devuelve `false`
   * si ese video aun no esta listo en el pool.
   */
  activarYa: (indice: number) => boolean;
  /** Un toque en el video actual: pausa o reanuda, y recuerda que fue a mano. */
  alternar: () => void;
};

/** Ejecuta una orden sobre un reproductor que quiza ya se libero (ver `VideoPlayer.tsx`). */
function seguro(accion: () => void): void {
  try {
    accion();
  } catch {
    // Reproductor ya liberado: no queda nada que hacer.
  }
}

function fuenteDe(video: VideoDelMuro): VideoSource {
  // `useCaching` como hasta ahora: volver a un video ya visto no toca la red.
  return video.isStream ? { uri: video.uri! } : { uri: video.uri!, useCaching: true };
}

/**
 * EL POOL DE TRES REPRODUCTORES DEL MURO (anterior, actual y siguiente).
 *
 * Vive en el feed, no en las celdas: las celdas solo pintan su `VideoView`
 * con el reproductor que este hook les asigna. Al cambiar el indice activo no
 * se crea nada: `rotarPool` decide que ranura queda libre y esa carga el video
 * nuevo con `replaceAsync`. El siguiente y el anterior quedan PAUSADOS en su
 * primer fotograma, asi que deslizar es solo `play()`.
 *
 * Siempre tres reproductores, sea cual sea el largo del feed: memoria y
 * decodificadores constantes. Con el muro inactivo (otra pestana) se vacian
 * para soltar los decodificadores; al desmontar los libera expo-video.
 */
export function usePoolDeReproductores({
  videos,
  indiceActivo,
  activo,
  silenciado,
  coordinador,
  medir,
  alFallarVideo,
}: {
  videos: readonly VideoDelMuro[];
  indiceActivo: number;
  /** El feed se esta viendo (su pestana). */
  activo: boolean;
  silenciado: boolean;
  coordinador: CoordinadorDePrecarga;
  /** Medir el arranque (`lib/medicionDeVideo`): solo el muro de Inicio. */
  medir: boolean;
  alFallarVideo?: (id: string) => void;
}): PoolDeReproductores {
  const silencio = useRef(silenciado);
  silencio.current = silenciado;
  const configurar = useCallback((p: VideoPlayer) => {
    p.loop = true;
    p.muted = silencio.current;
    p.timeUpdateEventInterval = INTERVALO_DE_AVANCE_S;
    // Nace como vecino: nunca empieza pidiendo 15 s de algo que no se ve.
    p.bufferOptions = { ...BUFFER_VECINO };
  }, []);
  // TRES llamadas fijas, nunca en un bucle: el numero de hooks no puede variar.
  const r0 = useVideoPlayer(null, configurar);
  const r1 = useVideoPlayer(null, configurar);
  const r2 = useVideoPlayer(null, configurar);
  // Tupla fija: indexarla con 0..2 nunca da `undefined`.
  const reproductores = useMemo(() => [r0, r1, r2] as const, [r0, r1, r2]);
  const reproductorDe = useCallback((i: number): VideoPlayer => reproductores[i as 0 | 1 | 2], [reproductores]);

  /*
    Estado del pool en referencias: cambia en cada deslizamiento y no debe
    redibujar el muro. Las celdas se enteran por `suscribir`.
  */
  const ranuras = useRef<readonly Ranura[]>(poolVacio());
  const idActivo = useRef<string | null>(null);
  const oyentes = useRef(new Set<() => void>());
  /** Ranuras con un `replaceAsync` en vuelo: no se les da `play()` hasta que acabe. */
  const cargando = useRef(new Set<number>());
  /**
   * Cuantas cargas lleva cada ranura. Si una ranura se recarga antes de que
   * acabe la anterior, el aviso de la vieja no puede dar por lista la nueva.
   */
  const generacion = useRef([0, 0, 0]);
  /** La persona pauso el actual con un toque: nada lo reanuda solo. */
  const pausadoAMano = useRef(false);
  const enfocado = useRef(true);
  const appActiva = useRef(AppState.currentState === 'active');
  const muroActivo = useRef(activo);
  muroActivo.current = activo;
  const datos = useRef(new Map<string, VideoDelMuro>());
  const fotogramas = useRef(new Set<string>());
  const perfiles = useRef<(PerfilDeBuffer | null)[]>([null, null, null]);
  const avisoDeError = useRef(alFallarVideo);
  avisoDeError.current = alFallarVideo;
  const midiendo = useRef(medir);
  midiendo.current = medir;

  const avisar = useCallback(() => {
    for (const oyente of oyentes.current) oyente();
  }, []);

  const ranuraActiva = useCallback((): number => {
    const id = idActivo.current;
    if (!id) return -1;
    return ranuras.current.findIndex((r) => r.enVentana && r.id === id);
  }, []);

  /** Perfil de buffer por papel: el de `lib/precargaDeVideos`, sin cambiar sus reglas. */
  const aplicarPerfiles = useCallback(() => {
    const activa = ranuraActiva();
    const indice = activa >= 0 ? ranuras.current[activa]!.indice : null;
    ranuras.current.forEach((r, i) => {
      const papel = indice === null ? null : papelDe(r, indice);
      const perfil = papel === null ? BUFFER_VECINO : perfilDeBuffer(papel, coordinador.estado());
      if (perfiles.current[i] === perfil) return;
      perfiles.current[i] = perfil;
      seguro(() => {
        reproductorDe(i).bufferOptions = { ...perfil };
      });
    });
  }, [coordinador, ranuraActiva, reproductores]);

  /** Solo el actual suena, y solo si el muro, la pantalla y la app estan delante. */
  const aplicarPapeles = useCallback(() => {
    const activa = ranuraActiva();
    const puede = muroActivo.current && enfocado.current && appActiva.current && !pausadoAMano.current;
    reproductores.forEach((p, i) => {
      if (i === activa && puede) {
        if (!cargando.current.has(i)) seguro(() => p.play());
      } else {
        seguro(() => p.pause());
      }
    });
  }, [ranuraActiva, reproductores]);

  const pausarTodo = useCallback(() => {
    for (const p of reproductores) seguro(() => p.pause());
  }, [reproductores]);

  /** Cambia cual es el actual: medicion, coordinador y pausa a mano. */
  const marcarActual = useCallback(
    (nuevoId: string | null) => {
      idActivo.current = nuevoId;
      pausadoAMano.current = false;
      if (!nuevoId) {
        coordinador.sinActivo();
        return;
      }
      // El cero de la medicion de «deslizamiento» es el gesto; aqui se dice
      // QUE video paso a ser el actual, antes de darle `play()`.
      const v = datos.current.get(nuevoId);
      if (midiendo.current && v) {
        medicionDeVideo.videoActivo(nuevoId, { hls: Boolean(v.isStream), bytes: v.bytes ?? null, almacen: v.almacen ?? 'supabase' });
        // Precargado: su primer fotograma ya estaba en pantalla al llegar.
        if (fotogramas.current.has(`${nuevoId}|${v.uri}`)) medicionDeVideo.primerFotograma(nuevoId);
      }
      coordinador.nuevoActivo();
    },
    [coordinador],
  );

  /*
    ROTAR al cambiar el indice o la lista. Lo que ya estaba cargado no se toca
    (`rotarPool` lo garantiza): una lista que crece al paginar no recarga nada.
  */
  useEffect(() => {
    datos.current = new Map(videos.map((v) => [v.id, v]));
    if (!activo) {
      /*
        Muro fuera de vista: se vacian las tres ranuras. Asi otra pestana con
        su propio pool no suma decodificadores, que es lo que hacia el muro de
        antes al desmontar sus reproductores.
      */
      if (ranuras.current.some((r) => r.id !== null)) {
        reproductores.forEach((p, i) => {
          generacion.current[i] = (generacion.current[i] ?? 0) + 1;
          seguro(() => p.pause());
          p.replaceAsync(null).catch(() => {});
        });
        ranuras.current = poolVacio();
        cargando.current.clear();
        fotogramas.current.clear();
        avisar();
      }
      if (idActivo.current !== null) {
        idActivo.current = null;
        coordinador.sinActivo();
      }
      return;
    }

    const { ranuras: nuevas, cargar } = rotarPool(ranuras.current, videos, indiceActivo);
    for (const i of cargar) {
      const ranura = nuevas[i]!;
      const video = ranura.id ? datos.current.get(ranura.id) : undefined;
      if (!video?.uri) continue;
      const previa = ranuras.current[i];
      if (previa?.id) fotogramas.current.delete(`${previa.id}|${previa.uri}`);
      const p = reproductorDe(i);
      cargando.current.add(i);
      const esta = (generacion.current[i] ?? 0) + 1;
      generacion.current[i] = esta;
      seguro(() => p.pause());
      // `replaceAsync`: en iOS `replace` carga el asset en el hilo de la UI.
      p.replaceAsync(fuenteDe(video))
        .catch(() => {
          // Un fallo de carga lo cuenta `statusChange: error`; aqui nada.
        })
        .finally(() => {
          if (generacion.current[i] !== esta) return;
          cargando.current.delete(i);
          aplicarPapeles();
        });
    }
    ranuras.current = nuevas;

    const nuevoId = videos[indiceActivo]?.id ?? null;
    const cambioElActual = nuevoId !== idActivo.current;
    if (cambioElActual) marcarActual(nuevoId);
    aplicarPerfiles();
    aplicarPapeles();
    // Las celdas se enteran de su ranura y de cual es la actual (controles).
    if (cargar.length > 0 || cambioElActual) avisar();
  }, [videos, indiceActivo, activo, reproductores, coordinador, aplicarPapeles, aplicarPerfiles, avisar, marcarActual]);

  // El reparto de buffer se reajusta en caliente con el estado del muro.
  useEffect(() => coordinador.suscribir(aplicarPerfiles), [coordinador, aplicarPerfiles]);

  // Silencio global del Inicio: los tres a la vez, para que el siguiente llegue igual.
  useEffect(() => {
    for (const p of reproductores) {
      seguro(() => {
        p.muted = silenciado;
      });
    }
  }, [silenciado, reproductores]);

  /*
    Avisos de los tres reproductores, suscritos UNA vez. Cada aviso mira si
    viene de la ranura actual: solo esa se mide y solo esa informa al
    coordinador de cuanto buffer lleva.
  */
  useEffect(() => {
    const subs = reproductores.flatMap((p, i) => {
      const esActual = () => ranuraActiva() === i;
      const leer = (cargandoDatos: boolean) => {
        let reproduciendo = false;
        let currentTime = 0;
        let bufferedPosition = 0;
        let duration = 0;
        seguro(() => {
          reproduciendo = p.playing;
          currentTime = p.currentTime;
          bufferedPosition = p.bufferedPosition;
          duration = p.duration;
        });
        coordinador.lecturaDelActivo({ cargando: cargandoDatos, reproduciendo, currentTime, bufferedPosition, duration });
      };
      const estaCargando = () => {
        let s = false;
        seguro(() => {
          s = p.status === 'loading';
        });
        return s;
      };
      return [
        p.addListener('playingChange', ({ isPlaying }) => {
          if (!esActual()) return;
          const id = idActivo.current;
          if (isPlaying && id && midiendo.current) medicionDeVideo.reproduciendo(id);
          leer(estaCargando());
        }),
        p.addListener('statusChange', ({ status }) => {
          const ranura = ranuras.current[i];
          if (status === 'error' && ranura?.enVentana && ranura.id) avisoDeError.current?.(ranura.id);
          if (!esActual()) return;
          const id = idActivo.current;
          if (id && midiendo.current) medicionDeVideo.estado(id, status);
          leer(status === 'loading');
        }),
        p.addListener('timeUpdate', () => {
          if (esActual()) leer(estaCargando());
        }),
      ];
    });
    return () => {
      for (const s of subs) s.remove();
    };
  }, [reproductores, coordinador, ranuraActiva]);

  // Salir de la pantalla pausa; volver reanuda el actual (salvo pausa a mano).
  useFocusEffect(
    useCallback(() => {
      enfocado.current = true;
      aplicarPapeles();
      return () => {
        enfocado.current = false;
        pausarTodo();
      };
    }, [aplicarPapeles, pausarTodo]),
  );

  // Con el movil en el bolsillo no suena nada; al volver sigue donde iba.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (estado) => {
      appActiva.current = estado === 'active';
      if (appActiva.current) aplicarPapeles();
      else pausarTodo();
    });
    return () => sub.remove();
  }, [aplicarPapeles, pausarTodo]);

  /*
    APAGAR ANTES DE QUE SE LOS LLEVEN (la misma trampa que `VideoPlayer.tsx`):
    `useVideoPlayer` libera en una limpieza pasiva y Android encola la parada.
    La limpieza de layout corre antes y aqui los reproductores siguen vivos.
  */
  useLayoutEffect(() => {
    return () => {
      for (const p of reproductores) {
        seguro(() => {
          p.pause();
          p.muted = true;
        });
      }
    };
  }, [reproductores]);

  // Al salir del muro, nadie a quien dejar sitio en la red.
  useEffect(() => () => coordinador.sinActivo(), [coordinador]);

  return useMemo<PoolDeReproductores>(
    () => ({
      suscribir: (oyente) => {
        oyentes.current.add(oyente);
        return () => {
          oyentes.current.delete(oyente);
        };
      },
      ranuras: () => ranuras.current,
      idActivo: () => idActivo.current,
      reproductor: reproductorDe,
      primerFotograma: (id) => {
        const v = datos.current.get(id);
        if (v) fotogramas.current.add(`${id}|${v.uri}`);
        if (midiendo.current) medicionDeVideo.primerFotograma(id);
      },
      activarYa: (indice) => {
        if (!muroActivo.current) return false;
        const i = ranuras.current.findIndex((x) => x.enVentana && x.indice === indice);
        const r = ranuras.current[i];
        if (!r?.id || cargando.current.has(i)) return false;
        if (r.id !== idActivo.current) {
          marcarActual(r.id);
          aplicarPerfiles();
          aplicarPapeles();
          avisar();
        }
        return true;
      },
      alternar: () => {
        const i = ranuraActiva();
        if (i < 0) return;
        const p = reproductorDe(i);
        seguro(() => {
          if (p.playing) {
            pausadoAMano.current = true;
            p.pause();
          } else {
            pausadoAMano.current = false;
            p.play();
          }
        });
      },
    }),
    [reproductorDe, ranuraActiva, marcarActual, aplicarPerfiles, aplicarPapeles, avisar],
  );
}

/** Ranura que pinta una celda, para `useSyncExternalStore` (un numero: comparacion barata). */
export function ranuraDeLaCelda(pool: PoolDeReproductores, id: string, uri: string | undefined): number {
  return ranuraDe(pool.ranuras(), id, uri);
}
