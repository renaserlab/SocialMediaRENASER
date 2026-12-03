import React, { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useEventListener } from 'expo';
import { Image as ExpoImage } from 'expo-image';
import { VideoView, type VideoPlayer } from 'expo-video';

import { CirculoDePlay } from '@/components/CirculoDePlay';
import { VideoProgress } from '@/components/VideoProgress';
import {
  crearAlmacenDelPool,
  ranuraDeLaCelda,
  useMotorDelPool,
  type AlmacenDelPool,
  type OpcionesDelPool,
  type PoolDeReproductores,
} from '@/hooks/usePoolDeReproductores';
import { perfMark } from '@/lib/perf';
import { useTranslation } from '@/i18n/useTranslation';

/**
 * El pool del muro, para las celdas. El valor es un objeto ESTABLE: el
 * contexto no redibuja a nadie; cada celda se suscribe a SU ranura.
 */
const ContextoDelPool = createContext<PoolDeReproductores | null>(null);

/**
 * El pool del muro para las celdas de debajo.
 *
 * El almacen es estable y vive siempre; los TRES reproductores (el motor)
 * solo existen mientras este feed se ve. Inicio monta «Para ti» y «Siguiendo»
 * a la vez, y el que no se ve tiene que quedarse con cero reproductores, como
 * el muro de antes. El motor va DETRAS de la lista y en su propio hueco, asi
 * que montarlo o quitarlo no vuelve a montar la lista.
 */
export function ProveedorDelPool({
  children,
  refDelPool,
  activo,
  ...opciones
}: OpcionesDelPool & {
  children: React.ReactNode;
  /** El feed se esta viendo (su pestana). Sin eso, no hay reproductores. */
  activo: boolean;
  /** Para que el muro (por encima del proveedor) pueda adelantar y asentar el actual. */
  refDelPool?: React.MutableRefObject<PoolDeReproductores | null>;
}) {
  const [almacen] = useState(crearAlmacenDelPool);
  if (refDelPool) refDelPool.current = almacen;
  return (
    <ContextoDelPool.Provider value={almacen}>
      {children}
      {activo ? <MotorDelPool almacen={almacen} {...opciones} /> : null}
    </ContextoDelPool.Provider>
  );
}

function MotorDelPool({ almacen, ...opciones }: OpcionesDelPool & { almacen: AlmacenDelPool }) {
  useMotorDelPool(almacen, opciones);
  return null;
}

type Props = {
  id: string;
  uri: string;
  posterUrl?: string;
  posterCacheKey?: string;
  contentFit: 'cover' | 'contain';
  /** Separacion de la barra de progreso respecto al borde inferior. */
  controlsBottomInset: number;
};

/**
 * La capa de video de una tarjeta del muro con el pool encendido.
 *
 * NO CREA REPRODUCTORES: pinta el `VideoView` del que el pool le asigna (si es
 * la actual o una vecina) y, si no le toca ninguno, solo su poster. El poster
 * sigue ENCIMA hasta que el reproductor pinta su primer fotograma, que en las
 * vecinas ocurre en pausa, antes de llegar a ellas.
 */
export function VideoDelPool(props: Props) {
  const pool = useContext(ContextoDelPool);
  const suscribir = useCallback((oyente: () => void) => (pool ? pool.suscribir(oyente) : () => {}), [pool]);
  const ranura = useSyncExternalStore(suscribir, () => (pool ? ranuraDeLaCelda(pool, props.id, props.uri) : -1));
  const esActual = useSyncExternalStore(suscribir, () => pool?.idActivo() === props.id);

  const player = pool && ranura >= 0 ? pool.reproductor(ranura) : null;
  if (!pool || !player) return <Poster {...props} />;
  return (
    <CapaConReproductor
      // Un VideoView por (ranura, video). Cambiar el `player` de un VideoView
      // ya montado, en Android, lanza si ese reproductor ya paso a otra vista
      // (`hasBeenDisconnectedFromPlayerView`); montar uno nuevo es seguro.
      key={`${ranura}|${props.id}|${props.uri}`}
      {...props}
      pool={pool}
      player={player}
      esActual={esActual}
    />
  );
}

function Poster({ posterUrl, posterCacheKey, contentFit }: Props) {
  if (!posterUrl) return null;
  return (
    <ExpoImage
      source={{ uri: posterUrl, cacheKey: posterCacheKey }}
      style={StyleSheet.absoluteFill}
      contentFit={contentFit}
      cachePolicy="disk"
      recyclingKey={posterCacheKey ?? posterUrl}
    />
  );
}

function CapaConReproductor({
  pool,
  player,
  esActual,
  ...props
}: Props & { pool: PoolDeReproductores; player: VideoPlayer; esActual: boolean }) {
  const { t } = useTranslation();
  const [reproduciendo, setReproduciendo] = useState(() => {
    try {
      return player.playing;
    } catch {
      return false;
    }
  });
  /*
    Si la vista se vuelve a montar con un reproductor que ya tiene imagen (la
    celda se recicla, o vuelve el mismo video), su `onFirstFrameRender` no se
    repite: el poster se quedaria encima de un video que ya se ve.
  */
  const [conImagen, setConImagen] = useState(() => reproduciendo || pool.tieneFotograma(props.id));
  /*
    La persona pauso ESTE video con un toque. Solo decide si se ensena el
    circulo de play: en un muro que reproduce solo, sobra mientras arranca.
  */
  const [pausaAMano, setPausaAMano] = useState(false);
  useEffect(() => {
    if (!esActual) setPausaAMano(false);
  }, [esActual]);

  useEventListener(player, 'playingChange', ({ isPlaying }) => {
    setReproduciendo(isPlaying);
    // Red de seguridad: si el aviso de primer fotograma no llegara (iOS lo
    // emite una sola vez por fuente), reproducir ya implica que hay imagen.
    if (isPlaying) setConImagen(true);
  });

  // La pausa a mano la decide el pool (la misma regla para el toque y el circulo).
  const alternar = useCallback(() => setPausaAMano(pool.alternar()), [pool]);

  const buscar = useCallback(
    (segundos: number) => {
      try {
        player.currentTime = segundos;
      } catch {
        // Reproductor ya liberado.
      }
    },
    [player],
  );

  return (
    <View style={StyleSheet.absoluteFill}>
      <VideoView
        style={StyleSheet.absoluteFill}
        player={player}
        contentFit={props.contentFit}
        nativeControls={false}
        fullscreenOptions={{ enable: false }}
        allowsPictureInPicture={false}
        onFirstFrameRender={() => {
          perfMark('VIDEO_FIRST_FRAME');
          setConImagen(true);
          pool.primerFotograma(props.id);
        }}
      />
      {conImagen ? null : (
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <Poster {...props} />
        </View>
      )}
      {esActual ? (
        <>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={alternar}
            accessibilityRole="button"
            accessibilityLabel={reproduciendo ? t('video.pause') : t('video.play')}
          >
            {pausaAMano ? (
              <View style={styles.centrado} pointerEvents="none">
                <CirculoDePlay />
              </View>
            ) : null}
          </Pressable>
          <VideoProgress player={player} onSeek={buscar} bottom={props.controlsBottomInset} />
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  centrado: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
});
