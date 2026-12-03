/**
 * Ordenes y lecturas sobre un reproductor de expo-video que quiza ya no existe.
 *
 * Las comparten `VideoPlayer`, `VideoProgress` y el pool del muro
 * (`hooks/usePoolDeReproductores`): las tres sufren la misma trampa y la
 * solucion no puede vivir copiada en tres sitios.
 */

/**
 * Ejecuta una accion sobre el reproductor tolerando que ya no exista.
 *
 * `useVideoPlayer` libera el reproductor NATIVO al desmontar el componente,
 * pero las limpiezas de los efectos de React corren despues. Al salir de una
 * pantalla con video, `player.pause()` se ejecutaba sobre un objeto ya
 * liberado y lanzaba NativeSharedObjectNotFoundException, que tumbaba la app
 * con una pantalla roja.
 *
 * expo-video no expone forma de saber si el reproductor sigue vivo, asi que se
 * captura el fallo. Es seguro porque estas llamadas son de control de
 * reproduccion: si el reproductor ya no esta, no hay nada que pausar.
 */
export function safely(action: () => void): void {
  try {
    action();
  } catch {
    // Reproductor ya liberado; no queda nada que hacer.
  }
}

/** Lee un numero del reproductor devolviendo 0 si ya no esta disponible. */
export function readNumber(read: () => number): number {
  try {
    const value = read();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}
