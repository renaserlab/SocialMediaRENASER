import React, { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { useEventListener } from 'expo';
import { Image as ExpoImage } from 'expo-image';
import { VideoView, type VideoPlayer } from 'expo-video';

import { VideoProgress } from '@/components/VideoProgress';
import {
  ranuraDeLaCelda,
  usePoolDeReproductores,
  type PoolDeReproductores,
} from '@/hooks/usePoolDeReproductores';
import { perfMark } from '@/lib/perf';
import { palette } from '@/theme/tokens';
import { useTranslation } from '@/i18n/useTranslation';

// Superficie de video: siempre la paleta oscura, como el resto del muro.
const media = palette('dark');

/**
 * El pool del muro, para las celdas. El valor es un objeto ESTABLE: el
 * contexto no redibuja a nadie; cada celda se suscribe a SU ranura.
 */
const ContextoDelPool = createContext<PoolDeReproductores | null>(null);

/** Monta el pool de tres reproductores y se lo da a las celdas de debajo. */
export function ProveedorDelPool({
  children,
  refDelPool,
  ...opciones
}: Parameters<typeof usePoolDeReproductores>[0] & {
  children: React.ReactNode;
  /** Para que el muro (por encima del proveedor) pueda adelantar el actual. */
  refDelPool?: React.MutableRefObject<PoolDeReproductores | null>;
}) {
  const pool = usePoolDeReproductores(opciones);
  if (refDelPool) refDelPool.current = pool;
  return <ContextoDelPool.Provider value={pool}>{children}</ContextoDelPool.Provider>;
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

  if (!pool || ranura < 0) return <Poster {...props} />;
  return (
    <CapaConReproductor
      // Un VideoView por (ranura, video). Cambiar el `player` de un VideoView
      // ya montado, en Android, lanza si ese reproductor ya paso a otra vista
      // (`hasBeenDisconnectedFromPlayerView`); montar uno nuevo es seguro.
      key={`${ranura}|${props.id}|${props.uri}`}
      {...props}
      pool={pool}
      player={pool.reproductor(ranura)}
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
  const [conImagen, setConImagen] = useState(false);
  const [reproduciendo, setReproduciendo] = useState(() => {
    try {
      return player.playing;
    } catch {
      return false;
    }
  });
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

  const alternar = useCallback(() => {
    setPausaAMano(reproduciendo);
    pool.alternar();
  }, [pool, reproduciendo]);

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
            {!reproduciendo && pausaAMano ? (
              <View style={styles.centrado} pointerEvents="none">
                <View style={[styles.circulo, { backgroundColor: media.overlay, borderColor: media.text }]}>
                  <Feather name="play" size={30} color={media.text} />
                </View>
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
  circulo: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
});
