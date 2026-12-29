// What the slideshow page remembers of the pictures it saved, in this browser only: a display cannot
// send its pictures back, it only tells a checksum of each. Every record belongs to one checksum and
// one kind of display. Without IndexedDB (a private window, blocked storage) nothing is remembered.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplaySlideshowPreviews = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MOST = 1000;
  let opened = null;

  const done = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function open() {
    opened ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('opendisplay-slideshow', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('pictures').createIndex('saved', 'saved');
      done(request).then(resolve, reject);
    });
    return opened;
  }

  const keyOf = (kind, digest) => `${kind}/${digest.toString(16).padStart(8, '0')}`;

  /** The remembered pictures among these checksums: a Map from checksum to { name, look, light, source, thumb }. */
  async function load(kind, digests) {
    const found = new Map();
    try {
      const pictures = (await open()).transaction('pictures').objectStore('pictures');
      await Promise.all([...new Set(digests)].map(async digest => {
        const record = await done(pictures.get(keyOf(kind, digest)));
        if (record) found.set(digest, record);
      }));
    } catch (e) { /* nothing is remembered */ }
    return found;
  }

  /** Remembers one picture, and forgets those saved longest ago beyond MOST. */
  async function save(kind, digest, { name, look, light, source, thumb }) {
    try {
      const pictures = (await open()).transaction('pictures', 'readwrite').objectStore('pictures');
      await done(pictures.put({ name, look, light, source, thumb, saved: Date.now() }, keyOf(kind, digest)));
      const extra = await done(pictures.count()) - MOST;
      if (extra > 0) for (const key of await done(pictures.index('saved').getAllKeys(null, extra))) pictures.delete(key);
    } catch (e) { /* the page still works, only without previews next time */ }
  }

  return { load, save };
});
