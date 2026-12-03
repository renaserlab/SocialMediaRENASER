import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useVideoPlayer, type VideoPlayer, type VideoSource } from 'expo-video';

import { medicionDeVideo } from '@/lib/medicionDeVideoEnApp';
import { readNumber, safely } from '@/components/reproductorSeguro';
import {
  papelDe,
  poolVacio,
  ranuraDe,
  reconciliarAlAsentar,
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
 * Lo que ven las celdas y el muro. Es un objeto ESTABLE con oyentes, fuera del
 * estado de React: al rotar solo se redibujan las celdas cuya ranura cambia
 * (con `useSyncExternalStore`), no la lista entera ni el muro.
 */
export type PoolDeReproductores = {
  suscribir: (oyente: () => void) => () => void;
  /** Foto inmutable de las ranuras: cambia de identidad solo al rotar. */
  ranuras: () => readonly Ranura[];
  /** Id del video actual, o null sin pool (feed inactivo). */
  idActivo: () => string | null;
  /** El reproductor de una ranura, o null si el pool no esta montado. */
  reproductor: (ranura: number) => VideoPlayer | null;
  /** Ya hay imagen de `id` en su reproductor (su primer fotograma se pinto). */
  tieneFotograma: (id: string) => boolean;
  /** La celda ya pinto el primer fotograma de `id` (va a la medicion). */
  primerFotograma: (id: string) => void;
  /**
   * El muro ya sabe a que pagina va (al soltar el dedo): el video de ese
   * indice, si ya esta cargado, pasa a ser el actual AHORA, sin esperar al
   * render de React. Es una APUESTA: la confirma o la corrige `asentar`.
   * Devuelve `false` si ese video aun no esta listo en el pool.
   */
  activarYa: (indice: number) => boolean;
  /**
   * La lista se asento en `indice`: esa es la verdad. Si no coincide con lo
   * adelantado, se para lo adelantado, suena el de verdad y la medicion tira
   * el tramo falso (`reconciliarAlAsentar`). Funciona aunque el estado de
   * React no cambie, que es justo el caso de una prediccion fallida.
   */
  asentar: (indice: number) => void;
  /**
   * Un toque en el video actual: pausa o reanuda. Devuelve si queda en pausa
   * A MANO, que es lo que decide el circulo de play de la celda.
   */
  alternar: () => boolean;
};

/** Lo que el motor (los tres reproductores) aporta al almacen mientras existe. */
type Motor = Omit<PoolDeReproductores, 'suscribir'>;

/** El almacen del pool con el enchufe para su motor. */
export type AlmacenDelPool = PoolDeReproductores & {
  conectar: (motor: Motor | null) => void;
  avisar: () => void;
};

const SIN_RANURAS: readonly Ranura[] = poolVacio().map((r) => ({ ...r }));

/**
 * El almacen ESTABLE que reciben las celdas.
 *
 * POR QUE SEPARADO DEL MOTOR. El feed que no se ve (Inicio monta «Para ti» y
 * «Siguiendo» a la vez) no puede tener reproductores: cada uno es un
 * ExoPlayer con sus hilos aunque no tenga video. El motor —los tres
 * `useVideoPlayer`— solo se monta en el feed activo; el almacen sigue vivo y
 * estable para las celdas, que sin motor pintan su poster.
 */
export function crearAlmacenDelPool(): AlmacenDelPool {
  let motor: Motor | null = null;
  const oyentes = new Set<() => void>();
  const avisar = () => {
    for (const oyente of oyentes) oyente();
  };
  return {
    suscribir: (oyente) => {
      oyentes.add(oyente);
      return () => {
        oyentes.delete(oyente);
      };
    },
    ranuras: () => motor?.ranuras() ?? SIN_RANURAS,
    idActivo: () => motor?.idActivo() ?? null,
    reproductor: (i) => motor?.reproductor(i) ?? null,
    tieneFotograma: (id) => motor?.tieneFotograma(id) ?? false,
    primerFotograma: (id) => motor?.primerFotograma(id),
    activarYa: (indice) => motor?.activarYa(indice) ?? false,
    asentar: (indice) => motor?.asentar(indice),
    alternar: () => motor?.alternar() ?? false,
    conectar: (nuevo) => {
      motor = nuevo;
      avisar();
    },
    avisar,
  };
}

function fuenteDe(video: VideoDelMuro): VideoSource {
  // `useCaching` como hasta ahora: volver a un video ya visto no toca la red.
  return video.isStream ? { uri: video.uri! } : { uri: video.uri!, useCaching: true };
}

/** Lo que el motor necesita del feed. */
export type OpcionesDelPool = {
  videos: readonly VideoDelMuro[];
  indiceActivo: number;
  silenciado: boolean;
  coordinador: CoordinadorDePrecarga;
  /** Medir el arranque (`lib/medicionDeVideo`): solo el muro de Inicio. */
  medir: boolean;
  alFallarVideo?: (id: string) => void;
};

/**
 * EL MOTOR DEL POOL: los tres reproductores del muro (anterior, actual y
 * siguiente). Solo se monta en el feed que se esta viendo (ver
 * `crearAlmacenDelPool`): desmontarlo libera los tres.
 *
 * Al cambiar el actual no se crea nada: `rotarPool` decide que ranura queda
 * libre y esa carga el video nuevo con `replaceAsync`. El siguiente y el
 * anterior quedan PAUSADOS en su primer fotograma, asi que deslizar es solo
 * `play()`. Siempre tres, sea cual sea el largo del feed: memoria y
 * decodificadores constantes.
 *
 * EL ACTUAL SE SIGUE POR ID, NO POR INDICE. El indice es de React y llega
 * tarde (la lista se asienta despues del `play()` adelantado), y la lista
 * cambia por debajo (paginar, renovar firmas, descartar). Si se recalculara
 * el actual desde el indice cada vez que cambia la lista, un cambio que
 * llegara entre soltar y asentar devolveria el sonido al video anterior.
 */
export function useMotorDelPool(
  almacen: AlmacenDelPool,
  { videos, indiceActivo, silenciado, coordinador, medir, alFallarVideo }: OpcionesDelPool,
): void {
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
    redibujar el muro. Las celdas se enteran por el almacen.
  */
  const ranuras = useRef<readonly Ranura[]>(poolVacio());
  const idActivo = useRef<string | null>(null);
  /** El actual se puso por adelantado (`activarYa`) y la lista no lo confirmo aun. */
  const adelantado = useRef(false);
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
  const lista = useRef(videos);
  lista.current = videos;
  const datos = useRef(new Map<string, VideoDelMuro>());
  const fotogramas = useRef(new Set<string>());
  const perfiles = useRef<(PerfilDeBuffer | null)[]>([null, null, null]);
  const indiceAplicado = useRef<number | null>(null);
  const avisoDeError = useRef(alFallarVideo);
  avisoDeError.current = alFallarVideo;
  const midiendo = useRef(medir);
  midiendo.current = medir;

  const claveDe = (id: string) => `${id}|${datos.current.get(id)?.uri ?? ''}`;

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
      safely(() => {
        reproductorDe(i).bufferOptions = { ...perfil };
      });
    });
  }, [coordinador, ranuraActiva, reproductorDe]);

  /** Solo el actual suena, y solo si la pantalla y la app estan delante. */
  const aplicarPapeles = useCallback(() => {
    const activa = ranuraActiva();
    const puede = enfocado.current && appActiva.current && !pausadoAMano.current;
    reproductores.forEach((p, i) => {
      if (i === activa && puede) {
        if (!cargando.current.has(i)) safely(() => p.play());
      } else {
        safely(() => p.pause());
      }
    });
  }, [ranuraActiva, reproductores]);

  const pausarTodo = useCallback(() => {
    for (const p of reproductores) safely(() => p.pause());
  }, [reproductores]);

  /** Cambia cual es el actual: medicion, coordinador y pausa a mano. */
  const marcarActual = useCallback(
    (nuevoId: string | null, { porAdelantado = false, descartarMedicion = false } = {}) => {
      const anterior = idActivo.current;
      // Una apuesta fallida no deja tramo: ese video no llego a verse.
      if (descartarMedicion && anterior && midiendo.current) medicionDeVideo.descartarActivo(anterior);
      idActivo.current = nuevoId;
      adelantado.current = porAdelantado;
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
        if (fotogramas.current.has(claveDe(nuevoId))) medicionDeVideo.primerFotograma(nuevoId);
      }
      coordinador.nuevoActivo();
    },
    [coordinador],
  );

  /**
   * Reparte las ranuras alrededor del actual (por su id) y carga lo que falte.
   * Lo ya cargado no se toca: una lista que crece al paginar no recarga nada.
   */
  const rotar = useCallback((): number => {
    const videosAhora = lista.current;
    const id = idActivo.current;
    const centro = id ? videosAhora.findIndex((v) => v.id === id) : -1;
    const { ranuras: nuevas, cargar } = rotarPool(ranuras.current, videosAhora, centro);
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
      safely(() => p.pause());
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
    return cargar.length;
  }, [reproductorDe, aplicarPapeles]);

  /** Pone `nuevoId` de actual (si hace falta), rota, reparte y avisa a las celdas. */
  const cambiarA = useCallback(
    (nuevoId: string | null, opciones?: { porAdelantado?: boolean; descartarMedicion?: boolean }) => {
      const cambio = nuevoId !== idActivo.current;
      if (cambio) marcarActual(nuevoId, opciones);
      const cargadas = rotar();
      aplicarPerfiles();
      aplicarPapeles();
      if (cambio || cargadas > 0) almacen.avisar();
    },
    [almacen, marcarActual, rotar, aplicarPerfiles, aplicarPapeles],
  );

  /** La lista dice cual es el de verdad (asentada o indice nuevo de React). */
  const asentarEn = useCallback(
    (indice: number) => {
      const asentado = lista.current[indice]?.id ?? null;
      const { cambiar, descartarMedicion } = reconciliarAlAsentar({
        actual: idActivo.current,
        adelantado: adelantado.current,
        asentado,
      });
      if (cambiar) {
        cambiarA(asentado, { descartarMedicion });
      } else {
        // Confirmado: deja de ser una apuesta.
        if (asentado !== null) adelantado.current = false;
        cambiarA(idActivo.current);
      }
    },
    [cambiarA],
  );

  /*
    Cambio de indice (React) o de lista. El indice NUEVO manda como si la
    lista se hubiera asentado. Si solo cambio la lista, el actual se mantiene
    por su id (aunque se haya movido de posicion o este adelantado); solo si
    desaparecio se toma el que haya ahora en el indice.
  */
  useEffect(() => {
    datos.current = new Map(videos.map((v) => [v.id, v]));
    const cambioIndice = indiceAplicado.current !== indiceActivo;
    indiceAplicado.current = indiceActivo;
    const sigue = idActivo.current !== null && videos.some((v) => v.id === idActivo.current);
    if (cambioIndice || !sigue) asentarEn(indiceActivo);
    else cambiarA(idActivo.current);
  }, [videos, indiceActivo, asentarEn, cambiarA]);

  // El reparto de buffer se reajusta en caliente con el estado del muro.
  useEffect(() => coordinador.suscribir(aplicarPerfiles), [coordinador, aplicarPerfiles]);

  // Silencio global del Inicio: los tres a la vez, para que el siguiente llegue igual.
  useEffect(() => {
    for (const p of reproductores) {
      safely(() => {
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
        safely(() => {
          reproduciendo = p.playing;
        });
        coordinador.lecturaDelActivo({
          cargando: cargandoDatos,
          reproduciendo,
          currentTime: readNumber(() => p.currentTime),
          bufferedPosition: readNumber(() => p.bufferedPosition),
          duration: readNumber(() => p.duration),
        });
      };
      const estaCargando = () => {
        let s = false;
        safely(() => {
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
    Enchufar el motor al almacen. En layout, como el apagado de abajo: al
    desmontar (el feed deja de verse) las celdas pasan a poster en el mismo
    commit, antes de que expo-video libere los reproductores.
  */
  useLayoutEffect(() => {
    almacen.conectar({
      ranuras: () => ranuras.current,
      idActivo: () => idActivo.current,
      reproductor: reproductorDe,
      tieneFotograma: (id) => fotogramas.current.has(claveDe(id)),
      primerFotograma: (id) => {
        fotogramas.current.add(claveDe(id));
        if (midiendo.current) medicionDeVideo.primerFotograma(id);
      },
      activarYa: (indice) => {
        const i = ranuras.current.findIndex((x) => x.enVentana && x.indice === indice);
        const r = ranuras.current[i];
        if (!r?.id || cargando.current.has(i)) return false;
        if (r.id !== idActivo.current) cambiarA(r.id, { porAdelantado: true });
        return true;
      },
      asentar: asentarEn,
      alternar: () => {
        const i = ranuraActiva();
        if (i < 0) return false;
        // La pausa a mano es la verdad, no `playing`: un video que aun carga
        // no esta «reproduciendo», y un toque ahi tiene que pausarlo.
        pausadoAMano.current = !pausadoAMano.current;
        aplicarPapeles();
        return pausadoAMano.current;
      },
    });
    return () => almacen.conectar(null);
  }, [almacen, reproductorDe, cambiarA, asentarEn, ranuraActiva, aplicarPapeles]);

  /*
    APAGAR ANTES DE QUE SE LOS LLEVEN (la misma trampa que `VideoPlayer.tsx`):
    `useVideoPlayer` libera en una limpieza pasiva y Android encola la parada.
    La limpieza de layout corre antes y aqui los reproductores siguen vivos.
  */
  useLayoutEffect(() => {
    return () => {
      for (const p of reproductores) {
        safely(() => {
          p.pause();
          p.muted = true;
        });
      }
    };
  }, [reproductores]);

  // Al salir del muro, nadie a quien dejar sitio en la red.
  useEffect(() => () => coordinador.sinActivo(), [coordinador]);
}

/** Ranura que pinta una celda, para `useSyncExternalStore` (un numero: comparacion barata). */
export function ranuraDeLaCelda(pool: PoolDeReproductores, id: string, uri: string | undefined): number {
  return ranuraDe(pool.ranuras(), id, uri);
}
