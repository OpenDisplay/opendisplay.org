#!/usr/bin/env node
/*
 * Adds a hash of the content to the address of every own script and style sheet in the pages:
 *   <script src="/js/od-v3.js">  ->  <script src="/js/od-v3.js?v=1a2b3c4d5e">
 *
 *   node .github/scripts/version-assets.js <folder of the site>
 *
 * The site sends no Cache-Control header, so browsers keep scripts for days without asking. Without
 * the hash, a reload after a release runs the new page with the old scripts. deploy-ftp-curl.sh runs
 * this on a copy of httpdocs/; the result is never committed. Files that a script loads by itself
 * (installers, presets, config.yaml) keep their address.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TAG = /(<script\b[^>]*?\ssrc=|<link\b[^>]*?\shref=)(["'])([^"'?#]+\.(?:js|css))(?:\?[^"'#]*)?\2/g;

function versionAssets(html, page, root) {
  return html.replace(TAG, (tag, start, quote, url) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return tag;   // another site
    const file = url.startsWith('/') ? path.join(root, url) : path.resolve(path.dirname(page), url);
    if (!fs.existsSync(file)) return tag;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    return `${start}${quote}${url}?v=${hash}${quote}`;
  });
}

if (require.main === module) {
  const root = process.argv[2] && path.resolve(process.argv[2]);
  if (!root || !fs.existsSync(path.join(root, 'index.html'))) {
    console.error('usage: version-assets.js <folder of the site>');
    process.exit(1);
  }
  let changed = 0;
  for (const name of fs.readdirSync(root, { recursive: true })) {
    if (!name.endsWith('.html')) continue;
    const page = path.join(root, name);
    const html = fs.readFileSync(page, 'utf8');
    const out = versionAssets(html, page, root);
    if (out === html) continue;
    fs.writeFileSync(page, out);
    changed++;
  }
  console.log(`added versions to the scripts and styles of ${changed} page(s)`);
}

module.exports = { versionAssets };
