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

module.exports = { listen, listening };
