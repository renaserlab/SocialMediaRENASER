import { useCallback, useState } from 'react';
import { useEventListener } from 'expo';
import type { VideoPlayer } from 'expo-video';

import { VideoScrubber } from '@/components/VideoScrubber';

/** Lee un numero del reproductor devolviendo 0 si ya no esta disponible. */
function readNumber(read: () => number): number {
  try {
    const value = read();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * Barra de avance, con su propio estado.
 *
 * Vive aparte a proposito: el reproductor avisa de por donde va cuatro veces
 * por segundo, y mientras ese dato se guardaba en el componente grande, CADA
 * aviso repintaba el video entero, la portada y la zona pulsable. Con dos o
 * tres videos a la vez en el muro eso eran una docena de repintados por
 * segundo tirando del mismo hilo que anima el desplazamiento. Aqui dentro,
 * cada aviso repinta solo esta barra.
 */
export function VideoProgress({
  player,
  onSeek,
  bottom,
}: {
  player: VideoPlayer;
  onSeek: (seconds: number) => void;
  bottom: number;
}) {
  const [progress, setProgress] = useState({ currentTime: 0, duration: 0 });

  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    setProgress({ currentTime, duration: readNumber(() => player.duration) });
  });

  const seek = useCallback(
    (seconds: number) => {
      onSeek(seconds);
      // Se adelanta el pintado: el reproductor tarda en confirmar la nueva
      // posicion y, mientras, la barra volveria un instante a donde estaba.
      setProgress((prev) => ({ ...prev, currentTime: seconds }));
    },
    [onSeek],
  );

  return (
    <VideoScrubber
      currentTime={progress.currentTime}
      duration={progress.duration}
      onSeek={seek}
      bottom={bottom}
    />
  );
}
