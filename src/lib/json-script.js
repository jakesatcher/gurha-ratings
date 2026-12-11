'use strict';

// JSON for embedding in <script type="application/json">: "<" is escaped so the data can never close
// the tag, and the two JavaScript line-terminator characters are escaped too.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').split(LS).join('\\u2028').split(PS).join('\\u2029');

module.exports = { jsonForScript };
