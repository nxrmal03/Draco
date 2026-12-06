// Vercel function: every /api, /auth and /gate request is routed here (see vercel.json).
// Static files in public/ are served by Vercel's CDN.
'use strict';
module.exports = require('../server.js').handler;
