// Bridge between the shared offline page and the native shell that hosts it.
// A build copies the matching platform-*.mjs to platform.mjs; the page only
// imports './platform.mjs' and never talks to a shell directly.
//
// Contract (every implementation exports the same `platform` object):
//   api(endpoint, path, id)    address passed to fetchApi: 'snapshot' | 'text'
//   fetchApi(url, { signal })  Promise<Response> with the desktop API semantics
//   resourceUrl(path, id)      address for an <img src> inside the snapshot
//   action(name, params)       pick | pdf | link
// The page also exposes window.packageImportStarted() and
// window.packageImportFinished(error|null) for the shell's import lifecycle.

const query = (params) => new URLSearchParams(params).toString();

export const platform = {
  api(endpoint, path, id) {
    return '/api/' + endpoint + (path === undefined ? '' : '?path=' + encodeURIComponent(path)
      + '&id=' + encodeURIComponent(id));
  },
  fetchApi(url, { signal } = {}) {
    return fetch(url, { signal });
  },
  resourceUrl(path, id) {
    return this.api('resource', path, id);
  },
  action(name, params = {}) {
    location.href = '/action/' + name + (Object.keys(params).length ? '?' + query(params) : '');
  },
};
