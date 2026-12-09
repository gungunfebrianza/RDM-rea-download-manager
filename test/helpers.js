'use strict';

// Shared test plumbing. Not a test file itself (npm test runs test/*.test.js).

/**
 * Start `server` on an OS-chosen free port (port 0) and resolve with the port.
 * Rejects on a listen error: a fixed or random port can collide with one already
 * in use, and an error nobody listens for turns into a test that just hangs.
 */
function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(0, host, () => {
      server.off('error', onError);
      resolve(server.address().port);
    });
  });
}

/** Wait for a server something else already told to listen; rejects on its listen error. */
function listening(server) {
  return new Promise((resolve, reject) => {
    if (server.listening) return resolve(server.address().port);
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      resolve(server.address().port);
    });
  });
}

/** A chrome.storage area kept in a plain object; get() follows Chrome's three forms. */
function storageArea(data, onWrite = () => {}) {
  return {
    async get(keys) {
      if (keys == null) return { ...data };
      if (typeof keys === 'string') keys = [keys];
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? data[k] : d]));
    },
    async set(obj) {
      Object.assign(data, obj);
      onWrite(obj);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
      onWrite({});
    },
  };
}

/**
 * The extension's `chrome` object for tests that run extension/*.js in a vm.
 * Anything not set up here is a stub: an API call resolves to undefined, and
 * `x.y.onZ.addListener(fn)` records fn as listeners['x.y.onZ']. So a new
 * listener or API in the extension no longer breaks every test that loads it.
 *
 * Returns { chrome, listeners, local, session, sessionWrites() }; local and
 * session are the live storage contents.
 */
function fakeChrome({ local = {}, session = {}, version = '0.0.0', id = 'ext', overrides = {} } = {}) {
  const listeners = {};
  let sessionWrites = 0;
  const explicit = {
    runtime: { id, getManifest: () => ({ version }), lastError: undefined },
    storage: { local: storageArea(local), session: storageArea(session, () => sessionWrites++) },
    ...overrides,
  };
  const wrap = (where, target) =>
    new Proxy(target, {
      get(t, key) {
        if (typeof key === 'symbol' || key === 'then') return t[key]; // not a thenable
        const name = where ? `${where}.${key}` : key;
        if (key in t) {
          const v = t[key];
          return v && typeof v === 'object' && !Array.isArray(v) ? wrap(name, v) : v;
        }
        if (key === 'addListener') return (fn) => (listeners[where] = fn);
        if (key === 'removeListener' || key === 'hasListener') return () => false;
        return wrap(name, function stub() {});
      },
      apply: () => Promise.resolve(undefined),
    });
  return { chrome: wrap('', explicit), listeners, local, session, sessionWrites: () => sessionWrites };
}

module.exports = { listen, listening, fakeChrome };
