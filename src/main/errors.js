'use strict';

// Every error the capture server sends carries one of these codes next to its
// message. The extension decides what to do from the code, never from the
// wording, so a message can be reworded freely. extension/background.js keeps
// the same list (ERR); a test checks the two agree.
const ERR = Object.freeze({
  OFFLINE: 'offline', // the extension could not reach the app (never sent by it)
  FORBIDDEN: 'forbidden',
  JSON_REQUIRED: 'json_required',
  NOT_FOUND: 'not_found',
  BAD_REQUEST: 'bad_request',
  NOT_PAIRED: 'not_paired',
  EXT_TOO_OLD: 'ext_too_old',
  PAIR_EXPIRED: 'pair_expired',
  PAIR_WRONG_CODE: 'pair_wrong_code',
  PAIR_TOO_MANY: 'pair_too_many',
  PAIR_DENIED: 'pair_denied',
  PAIR_CANCELLED: 'pair_cancelled',
});

/** An error with a code from ERR and optional extra fields for the answer. */
class CodedError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

module.exports = { ERR, CodedError };
