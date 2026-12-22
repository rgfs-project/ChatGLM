/* global localStorage, window, document */
// Theme before first paint. An external file: the production CSP
// (script-src 'self') blocks inline scripts.
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem('chatglm-theme');
  } catch {
    saved = null;
  }
  var dark =
    saved === 'dark' ||
    (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
})();
