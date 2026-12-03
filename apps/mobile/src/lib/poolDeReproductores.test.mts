import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  paginaAlSoltar,
  paginaTrasElPrimerMovimiento,
  papelDe,
  poolEncendido,
  poolVacio,
  ranuraDe,
  reconciliarAlAsentar,
  rotarPool,
  TAMANO_DEL_POOL,
  ventanaDelPool,
  type Ranura,
} from './poolDeReproductores.ts';

/*
  Lo que se fija aqui: tres reproductores fijos, deslizar uno recarga UNA
  ranura, y un video ya cargado nunca se mueve de ranura (si se moviera, su
  tarjeta perderia el primer fotograma que ya tenia pintado).
*/

const videos = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `v${i}`, uri: `https://cdn/v${i}.mp4` }));

/** Que video tiene cada ranura en ventana, por indice. */
const enVentana = (ranuras: readonly Ranura[]) =>
  ranuras
    .filter((r) => r.enVentana)
    .map((r) => r.indice)
    .sort((a, b) => (a ?? 0) - (b ?? 0));

test('la ventana es actual, siguiente y anterior, por ese orden de prioridad', () => {
  assert.deepEqual(ventanaDelPool(5, 10), [5, 6, 4]);
  assert.deepEqual(ventanaDelPool(0, 10), [0, 1]);
  assert.deepEqual(ventanaDelPool(9, 10), [9, 8]);
  assert.deepEqual(ventanaDelPool(0, 1), [0]);
  assert.deepEqual(ventanaDelPool(0, 0), []);
  assert.deepEqual(ventanaDelPool(-1, 10), []);
  assert.deepEqual(ventanaDelPool(10, 10), []);
});

test('el pool siempre tiene tres ranuras', () => {
  assert.equal(poolVacio().length, TAMANO_DEL_POOL);
  const lista = videos(50);
  let ranuras = poolVacio();
  for (let i = 0; i < 50; i++) {
    ranuras = rotarPool(ranuras, lista, i).ranuras;
    assert.equal(ranuras.length, 3);
  }
});

test('al arrancar se cargan el actual y el siguiente, en ese orden', () => {
  const { ranuras, cargar } = rotarPool(poolVacio(), videos(10), 0);
  assert.equal(cargar.length, 2);
  assert.equal(ranuras[cargar[0]].indice, 0, 'el actual se carga primero');
  assert.equal(ranuras[cargar[1]].indice, 1);
  assert.deepEqual(enVentana(ranuras), [0, 1]);
});

test('deslizar al siguiente recarga UNA sola ranura y no mueve las demas', () => {
  const lista = videos(10);
  const antes = rotarPool(rotarPool(poolVacio(), lista, 0).ranuras, lista, 1).ranuras;
  assert.deepEqual(enVentana(antes), [0, 1, 2]);
  const { ranuras, cargar } = rotarPool(antes, lista, 2);
  assert.equal(cargar.length, 1, 'solo carga el nuevo siguiente');
  assert.equal(ranuras[cargar[0]].indice, 3);
  // La ranura que se recicla es la del video que se queda atras (el 0).
  assert.equal(antes[cargar[0]].indice, 0);
  for (const id of ['v1', 'v2']) {
    assert.equal(
      ranuras.findIndex((r) => r.id === id),
      antes.findIndex((r) => r.id === id),
      `${id} sigue en su ranura`,
    );
  }
});

test('volver al anterior no recarga nada si ya estaba en el pool', () => {
  const lista = videos(10);
  let ranuras = poolVacio();
  for (const i of [0, 1, 2, 3]) ranuras = rotarPool(ranuras, lista, i).ranuras;
  const { cargar, ranuras: tras } = rotarPool(ranuras, lista, 2);
  // 2 y 3 ya estaban; solo entra el 1 en la ranura del 4.
  assert.equal(cargar.length, 1);
  assert.equal(tras[cargar[0]].indice, 1);
  assert.deepEqual(enVentana(tras), [1, 2, 3]);
});

test('un salto de mas de una posicion recarga lo que haga falta', () => {
  const lista = videos(20);
  const inicio = rotarPool(rotarPool(poolVacio(), lista, 0).ranuras, lista, 1).ranuras;
  const lejos = rotarPool(inicio, lista, 10);
  assert.equal(lejos.cargar.length, 3);
  assert.deepEqual(enVentana(lejos.ranuras), [9, 10, 11]);
  assert.equal(lejos.ranuras[lejos.cargar[0]].indice, 10, 'el actual primero');
  // Salto de dos: solo se conserva el que coincide.
  const dos = rotarPool(lejos.ranuras, lista, 12);
  assert.equal(dos.cargar.length, 2);
  assert.deepEqual(enVentana(dos.ranuras), [11, 12, 13]);
});

test('al final de la lista sobra una ranura y conserva lo que tenia', () => {
  const lista = videos(5);
  let ranuras = poolVacio();
  for (const i of [2, 3]) ranuras = rotarPool(ranuras, lista, i).ranuras;
  const fin = rotarPool(ranuras, lista, 4);
  assert.deepEqual(enVentana(fin.ranuras), [3, 4]);
  assert.equal(fin.cargar.length, 0, 'el 3 y el 4 ya estaban cargados');
  const fuera = fin.ranuras.find((r) => !r.enVentana);
  assert.equal(fuera?.indice, 2, 'la sobrante guarda el 2 por si se vuelve');
  // Y al volver, se reaprovecha sin recargar.
  const vuelta = rotarPool(fin.ranuras, lista, 3);
  assert.equal(vuelta.cargar.length, 0);
});

test('una lista de un video usa una ranura; una vacia, ninguna', () => {
  assert.equal(rotarPool(poolVacio(), videos(1), 0).cargar.length, 1);
  const vacia = rotarPool(rotarPool(poolVacio(), videos(3), 1).ranuras, [], 0);
  assert.equal(vacia.cargar.length, 0);
  assert.equal(vacia.ranuras.filter((r) => r.enVentana).length, 0);
});

test('si cambia la URL de un video (firma renovada) se recarga en su misma ranura', () => {
  const lista = videos(10);
  const antes = rotarPool(poolVacio(), lista, 0).ranuras;
  const renovada = lista.map((v) => (v.id === 'v1' ? { ...v, uri: 'https://cdn/v1.mp4?firma=nueva' } : v));
  const { ranuras, cargar } = rotarPool(antes, renovada, 0);
  assert.equal(cargar.length, 1);
  assert.equal(cargar[0], antes.findIndex((r) => r.id === 'v1'));
  assert.equal(ranuras[cargar[0]].uri, 'https://cdn/v1.mp4?firma=nueva');
});

test('si se quita un video de la lista, lo cargado se reaprovecha con su nuevo indice', () => {
  const lista = videos(10);
  let ranuras = poolVacio();
  for (const i of [0, 1, 2]) ranuras = rotarPool(ranuras, lista, i).ranuras;
  const sinV2 = lista.filter((v) => v.id !== 'v2');
  // Ahora el activo (indice 2) es v3, que ya estaba de siguiente.
  const { ranuras: tras, cargar } = rotarPool(ranuras, sinV2, 2);
  assert.equal(tras[ranuraDe(tras, 'v3', 'https://cdn/v3.mp4')].indice, 2);
  assert.equal(cargar.length, 1, 'solo entra v4 como siguiente');
});

test('videos sin URL no ocupan ranura', () => {
  const lista = videos(3).map((v, i) => (i === 1 ? { id: v.id } : v));
  const { ranuras } = rotarPool(poolVacio(), lista, 0);
  assert.deepEqual(enVentana(ranuras), [0]);
});

test('ranuraDe y papelDe solo responden por lo que esta en la ventana', () => {
  const lista = videos(10);
  const { ranuras } = rotarPool(rotarPool(poolVacio(), lista, 0).ranuras, lista, 1);
  assert.ok(ranuraDe(ranuras, 'v2', 'https://cdn/v2.mp4') >= 0);
  assert.equal(ranuraDe(ranuras, 'v2', 'https://cdn/otra.mp4'), -1);
  assert.equal(ranuraDe(ranuras, 'v5', 'https://cdn/v5.mp4'), -1);
  assert.equal(ranuraDe(ranuras, 'v2', undefined), -1);
  const papeles = ranuras.map((r) => papelDe(r, 1)).sort();
  assert.deepEqual(papeles, [-1, 0, 1]);
});

test('la pagina al soltar: media pagina decide, un toque se queda, lo demas espera', () => {
  const base = { altoDePagina: 800, indiceActivo: 3, total: 10 };
  assert.equal(paginaAlSoltar({ ...base, desplazamiento: 3 * 800 + 500 }), 4);
  assert.equal(paginaAlSoltar({ ...base, desplazamiento: 3 * 800 - 500 }), 2);
  assert.equal(paginaAlSoltar({ ...base, desplazamiento: 3 * 800 + 5 }), 3, 'un toque no es un deslizamiento');
  assert.equal(paginaAlSoltar({ ...base, desplazamiento: 3 * 800 + 200 }), null, 'depende del lanzamiento');
  // Nunca fuera de la lista.
  assert.equal(paginaAlSoltar({ ...base, indiceActivo: 9, desplazamiento: 9 * 800 + 600 }), 9);
  assert.equal(paginaAlSoltar({ ...base, indiceActivo: 0, desplazamiento: -500 }), 0);
  // Sin medida, no se adivina nada.
  assert.equal(paginaAlSoltar({ ...base, altoDePagina: 0, desplazamiento: 9999 }), 3);
});

test('tras soltar, la direccion del primer movimiento decide entre avanzar y rebotar', () => {
  const base = { altoDePagina: 800, indiceActivo: 3, total: 10 };
  const alSoltar = 3 * 800 + 200;
  assert.equal(paginaTrasElPrimerMovimiento({ ...base, alSoltar, ahora: alSoltar + 1 }), null, 'aun no se sabe');
  assert.equal(paginaTrasElPrimerMovimiento({ ...base, alSoltar, ahora: alSoltar + 12 }), 4, 'sigue: avanza');
  assert.equal(paginaTrasElPrimerMovimiento({ ...base, alSoltar, ahora: alSoltar - 12 }), 3, 'vuelve: rebota');
  const atras = 3 * 800 - 200;
  assert.equal(paginaTrasElPrimerMovimiento({ ...base, alSoltar: atras, ahora: atras - 12 }), 2);
  assert.equal(paginaTrasElPrimerMovimiento({ ...base, alSoltar: atras, ahora: atras + 12 }), 3);
  assert.equal(
    paginaTrasElPrimerMovimiento({ ...base, indiceActivo: 9, alSoltar: 9 * 800 + 200, ahora: 9 * 800 + 300 }),
    9,
    'no pasa del final',
  );
});

test('asentar corrige una prediccion equivocada y tira su medicion', () => {
  // Arrastra mas de media pagina hacia N+1 y lanza hacia atras: la lista vuelve a N.
  assert.deepEqual(reconciliarAlAsentar({ actual: 'n+1', adelantado: true, asentado: 'n' }), {
    cambiar: true,
    descartarMedicion: true,
  });
  // La prediccion acerto: nada que hacer.
  assert.deepEqual(reconciliarAlAsentar({ actual: 'n+1', adelantado: true, asentado: 'n+1' }), {
    cambiar: false,
    descartarMedicion: false,
  });
  // Sin prediccion (el pool no lo tenia listo): se cambia y la medicion vale.
  assert.deepEqual(reconciliarAlAsentar({ actual: 'n', adelantado: false, asentado: 'n+1' }), {
    cambiar: true,
    descartarMedicion: false,
  });
  // Sin video asentado (lista vacia): no se toca nada.
  assert.deepEqual(reconciliarAlAsentar({ actual: 'n', adelantado: true, asentado: null }), {
    cambiar: false,
    descartarMedicion: false,
  });
});

test('la bandera: Android, iOS solo en preview, nunca en produccion por una variable', () => {
  const base = { modo: 'solo-preview' as const, entorno: undefined, plataforma: 'android', desarrollo: false };
  assert.equal(poolEncendido({ ...base, canal: 'production' }), false);
  assert.equal(poolEncendido({ ...base, canal: null }), false);
  assert.equal(poolEncendido({ ...base, canal: 'preview' }), true);
  // Web nunca.
  assert.equal(poolEncendido({ ...base, canal: 'preview', plataforma: 'web' }), false);
  // iOS: solo el canal `preview` (TestFlight), y el interruptor de emergencia manda.
  assert.equal(poolEncendido({ ...base, canal: 'preview', plataforma: 'ios' }), true);
  assert.equal(poolEncendido({ ...base, canal: 'preview', plataforma: 'ios', entorno: 'off' }), false);
  assert.equal(poolEncendido({ ...base, modo: 'apagado', canal: 'preview', plataforma: 'ios' }), false);
  assert.equal(poolEncendido({ ...base, canal: 'production', plataforma: 'ios' }), false);
  assert.equal(poolEncendido({ ...base, canal: null, plataforma: 'ios', entorno: 'on', desarrollo: true }), false);
  assert.equal(poolEncendido({ ...base, modo: 'encendido', canal: 'production', plataforma: 'ios' }), false);
  // El interruptor de emergencia gana fuera de produccion.
  assert.equal(poolEncendido({ ...base, canal: 'preview', entorno: 'off' }), false);
  // `on` NO llega a produccion ni a preview: un .env de pruebas no publica nada.
  assert.equal(poolEncendido({ ...base, canal: 'production', entorno: 'on' }), false);
  assert.equal(poolEncendido({ ...base, canal: 'production', entorno: 'on', desarrollo: true }), false);
  assert.equal(poolEncendido({ ...base, modo: 'apagado', canal: 'preview', entorno: 'on' }), false);
  // `on` si vale en desarrollo o en un build local sin canal.
  assert.equal(poolEncendido({ ...base, canal: null, entorno: 'on' }), true);
  assert.equal(poolEncendido({ ...base, canal: 'development', entorno: 'on', desarrollo: true }), true);
  // En produccion lo enciende solo el codigo.
  assert.equal(poolEncendido({ ...base, modo: 'encendido', canal: 'production' }), true);
  assert.equal(poolEncendido({ ...base, modo: 'apagado', canal: 'preview' }), false);
});

/*
  Cableado: se mira el CODIGO FUENTE, como el resto de pruebas de componentes.
*/
const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const leer = (ruta: string) => readFileSync(join(SRC, ruta), 'utf8');

test('el pool crea exactamente tres reproductores y ninguno en las celdas', () => {
  const hook = leer('hooks/usePoolDeReproductores.ts');
  assert.equal(hook.match(/useVideoPlayer\(/g)?.length, 3);
  assert.match(hook, /replaceAsync/);
  const capa = leer('components/VideoDelPool.tsx');
  assert.doesNotMatch(capa, /useVideoPlayer\(/, 'la celda pinta, no crea reproductores');
});

test('con el pool encendido el muro no monta VideoPlayer por celda', () => {
  const celda = leer('components/ShortVideoItem.tsx');
  assert.match(celda, /conPool \?/);
  const feed = leer('components/FeedVerticalDeVideos.tsx');
  assert.match(feed, /FEATURE_POOL_DE_REPRODUCTORES/);
});

test('la pagina asentada corrige al pool aunque el indice de React no cambie', () => {
  const feed = leer('components/FeedVerticalDeVideos.tsx');
  assert.match(feed, /setIndiceActivo\(primero\.index\);\s*asentarEnPool\(primero\.index\);/);
  assert.match(feed, /onMomentumScrollEnd=\{alTerminarInercia\}/);
  assert.match(feed, /const alTerminarInercia = useCallback\([\s\S]{0,500}?asentarEnPool\(indice\);/);
  const hook = leer('hooks/usePoolDeReproductores.ts');
  assert.match(hook, /reconciliarAlAsentar\(/);
  assert.match(hook, /medicionDeVideo\.descartarActivo\(/);
});
