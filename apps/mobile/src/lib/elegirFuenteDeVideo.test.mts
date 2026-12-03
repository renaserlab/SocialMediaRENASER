import assert from 'node:assert/strict';
import test from 'node:test';

import { elegirFuenteDeVideo, esMp4DelFeed } from './elegirFuenteDeVideo.ts';

/*
  EL VIDEO «LANDING» (24/11/2026). Un HLS de Supabase tardaba 2-4 s en
  arrancar (dos listas por la API y el primer segmento fuera de la cache del
  CDN) y no entraba en la cache de disco. Su MP4 del feed da el primer mega
  en 0,2 s y se queda en disco. La pagina de detalle, que seguia con HLS,
  tardaba 5,2 s frente a 0,87 s en el muro: por eso la regla es una sola.
*/
const HLS = 'https://api.example/api/v1/media/770d/hls/master.m3u8';
const FEED = 'https://sb.example/storage/v1/object/sign/post-media/u/derived/770d/feed.mp4?token=x';
const ORIGINAL = 'https://sb.example/storage/v1/object/sign/post-media/u/1784-abc.mp4?token=x';

test('reconoce el MP4 del feed en Supabase y en S3, y no el original', () => {
  assert.equal(esMp4DelFeed('u/derived/770d/feed.mp4'), true);
  assert.equal(esMp4DelFeed('videos/u/m/feed-720-v1.mp4'), true);
  assert.equal(esMp4DelFeed('u/1784669750614-6nf1ljmb.mp4'), false);
  assert.equal(esMp4DelFeed('videos/u/m/original.mp4'), false);
  assert.equal(esMp4DelFeed(undefined), false);
});

test('con MP4 del feed se reproduce el MP4 y no el HLS, en nativo y en web', () => {
  const post = { streamUrl: HLS, mediaUrl: FEED, mediaPath: 'u/derived/770d/feed.mp4' };
  assert.deepEqual(elegirFuenteDeVideo(post, true), { uri: FEED, isStream: false });
  assert.deepEqual(elegirFuenteDeVideo(post, false), { uri: FEED, isStream: false });
});

test('el MP4 del feed de S3 tambien gana al HLS', () => {
  const post = {
    streamUrl: HLS,
    mediaUrl: 'https://cdn.example/videos/u/m/feed-720-v1.mp4?f',
    mediaPath: 'videos/u/m/feed-720-v1.mp4',
  };
  assert.deepEqual(elegirFuenteDeVideo(post, true), { uri: post.mediaUrl, isStream: false });
});

test('si lo unico que hay es el original, el HLS queda de respaldo en nativo', () => {
  // El original puede no estar intercalado ni tener el moov delante.
  const post = { streamUrl: HLS, mediaUrl: ORIGINAL, mediaPath: 'u/1784-abc.mp4' };
  assert.deepEqual(elegirFuenteDeVideo(post, true), { uri: HLS, isStream: true });
  // Sin ruta tampoco se puede afirmar que sea el del feed.
  assert.deepEqual(elegirFuenteDeVideo({ streamUrl: HLS, mediaUrl: ORIGINAL }, true), {
    uri: HLS,
    isStream: true,
  });
});

test('en la web nunca HLS: el MP4 que haya, aunque sea el original', () => {
  const post = { streamUrl: HLS, mediaUrl: ORIGINAL, mediaPath: 'u/1784-abc.mp4' };
  assert.deepEqual(elegirFuenteDeVideo(post, false), { uri: ORIGINAL, isStream: false });
});

test('solo HLS en nativo, o nada de nada', () => {
  assert.deepEqual(elegirFuenteDeVideo({ streamUrl: HLS }, true), { uri: HLS, isStream: true });
  assert.equal(elegirFuenteDeVideo({ streamUrl: HLS }, false), null);
  assert.equal(elegirFuenteDeVideo({}, true), null);
});
