import { StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';

import { palette } from '@/theme/tokens';

// Siempre sobre video: la paleta oscura, como el resto de capas del reproductor.
const media = palette('dark');

/**
 * El circulo de reproduccion que se pinta sobre un video parado.
 *
 * Uno solo para `VideoPlayer` y el pool del muro: si cada uno llevara su copia,
 * el muro y el resto de la app acabarian ensenando dos botones distintos.
 */
export function CirculoDePlay() {
  return (
    <View style={[styles.circulo, { backgroundColor: media.overlay, borderColor: media.text }]}>
      <Feather name="play" size={30} color={media.text} />
    </View>
  );
}

const styles = StyleSheet.create({
  circulo: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
});
