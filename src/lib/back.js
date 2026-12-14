'use strict';

// A page on this site to return to after a form ("/reports/teams?team=18#player-5"), or null. Never
// another site's address.
function safeBack(value) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!s || s.length > 500 || !s.startsWith('/') || s.startsWith('//') || /[\\\s<>"]/.test(s)) return null;
  return s;
}

module.exports = { safeBack };
