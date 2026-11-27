// The walk-through's stand-in for the server. Loaded first on every page, before any other script, so the
// showcase's own scripts (box.js, tour.js, Majordomo's pages) run unchanged and find this in place of the
// network: window.fetch never reaches anything but this site's own data files under /replay/data/.
(function () {
  'use strict';

  var DATA = '/replay/data/';                           // under the site's base path (install works it out)
  var WAIT_MS = 8000;                                   // long enough to read one fact; how long "Save changes" waits before the stored feedback
  var NOTICE = 'Not available on the shodomo demo.';    // the showcase's own refusal (showcase/gate.py)
  var UPLOADS_CLOSED = 'Uploads are closed in this public version. Pick a sketch above.';
  var LOST = "We couldn't find that submission. Please submit again.";
  var NOT_PUBLISHED = ['/logout', '/health/', '/db/export', '/showcase/health', '/showcase/admin'];   // walk.py's LEFT_OUT

  function json(status, body) { return { status: status, body: body }; }

  function pathOf(url) {
    var path = String(url).replace(/^[a-z]+:\/\/[^/]+/i, '');
    var q = path.indexOf('?');
    return { path: (q === -1 ? path : path.slice(0, q)).replace(/\/+$/, '') || '/', query: q === -1 ? '' : path.slice(q + 1) };
  }

  function param(query, name) {
    var parts = query ? query.split('&') : [];
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf('=');
      var key = eq === -1 ? parts[i] : parts[i].slice(0, eq);
      if (decodeURIComponent(key) === name) return decodeURIComponent((eq === -1 ? '' : parts[i].slice(eq + 1)).replace(/\+/g, ' '));
    }
    return '';
  }

  function notPublished(path) {
    for (var i = 0; i < NOT_PUBLISHED.length; i++) {
      var stem = NOT_PUBLISHED[i];     // an entry ending in "/" leaves out only what is below it
      if (stem.charAt(stem.length - 1) === '/' ? path.indexOf(stem) === 0 : (path === stem || path.indexOf(stem + '/') === 0)) return true;
    }
    return false;
  }

  /** What the walk-through answers to one request. `form` is {sample, hasFile} for a submit. Returns
   *  {status, body}; {data: name, pick: fn} when the answer is in a data file; or null: no answer, and no
   *  network either. `state.jobs` maps a job id to {sample, started}. */
  function answer(method, url, form, state, now) {
    var at = pathOf(url);
    var path = at.path;
    var base = state.base || '';          // the folder the walk-through is served under ("" at a site's root)
    if (base) {
      if (path === base) path = '/';
      else if (path.indexOf(base + '/') === 0) path = path.slice(base.length);
      else return (method || 'GET').toUpperCase() === 'GET' ? null : json(200, { error: NOTICE, showcase: true });
    }
    method = (method || 'GET').toUpperCase();
    if (method === 'POST' && path === '/student/submit') {
      if (!form || form.hasFile || !form.sample) return json(403, { error: UPLOADS_CLOSED });
      return {
        data: 'samples.json',
        pick: function (samples) {
          if (!samples || !Object.prototype.hasOwnProperty.call(samples, form.sample)) return json(400, { error: LOST });
          var id = 'replay-' + form.sample;
          state.jobs[id] = { submission: samples[form.sample], started: now };
          return json(202, { job: id });
        }
      };
    }
    if (method === 'GET' && path.indexOf('/student/job/') === 0) {
      var job = state.jobs[decodeURIComponent(path.slice('/student/job/'.length))];
      if (!job) return json(404, { error: LOST });
      var left = WAIT_MS - (now - job.started);
      if (left > 0) {
        return json(200, { state: 'running', position: 0, submission_id: null, error: null, wait_s: Math.ceil(left / 1000) });
      }
      return json(200, { state: 'done', position: 0, submission_id: job.submission, error: null, wait_s: 0 });
    }
    if (method === 'GET' && path === '/week-data') {
      var start = param(at.query, 'start');
      var topics = param(at.query, 'topics');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return json(400, { error: NOTICE });
      return {
        data: 'weeks.json',
        pick: function (weeks) {
          var week = weeks && weeks.weeks && weeks.weeks[start];
          if (week && Object.prototype.hasOwnProperty.call(week, topics)) return json(200, week[topics]);
          return json(200, weeks ? weeks.empty : { top_failing: [], most_improved: [], heatmap: null });
        }
      };
    }
    if (method === 'GET' && path === '/health/json') return json(200, { status: 'ok' });
    if (method === 'GET' && path === '/settings/check-updates') return json(200, { available: false });
    if (method === 'POST' && /^\/notifications\/\d+\/dismiss$/.test(path)) return json(204, null);
    if (method !== 'GET' && method !== 'HEAD') return json(200, { error: NOTICE, showcase: true });   // gate._inert's answer
    return null;
  }

  function install(win) {
    var realFetch = win.fetch ? win.fetch.bind(win) : null;
    // This script is always at <base>/replay/replay.js: that is how it learns the base.
    var self = win.document && win.document.currentScript && win.document.currentScript.src;
    var base = self ? pathOf(self).path.replace(/\/replay\/replay\.js$/, '') : '';
    if (base === '/') base = '';
    var state = { jobs: {}, base: base };
    var files = {};

    function dataFile(name) {
      if (!files[name]) {
        files[name] = realFetch(base + DATA + name, { credentials: 'omit' }).then(function (r) { return r.ok ? r.json() : null; },
                                                                          function () { return null; })
          .then(function (data) { if (data === null) delete files[name]; return data; });   // a failed read is tried again
      }
      return files[name];
    }

    function respond(result) {
      var body = result.status === 204 ? null : JSON.stringify(result.body);
      return new win.Response(body, { status: result.status, headers: { 'content-type': 'application/json' } });
    }

    win.fetch = function (input, opts) {
      opts = opts || {};
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      var method = opts.method || (input && input.method) || 'GET';
      var form = null;
      if (opts.body && typeof opts.body.get === 'function') {
        var file = opts.body.get('file');
        form = { sample: opts.body.get('sample') || '', hasFile: !!(file && typeof file === 'object' && (file.size > 0 || file.name)) };
      }
      var result;
      try { result = answer(method, url, form, state, Date.now()); } catch (e) { result = null; }
      if (result === null) return Promise.reject(new TypeError('The walk-through makes no network requests: ' + pathOf(url).path));
      if (result.data) return dataFile(result.data).then(function (data) { return respond(result.pick(data)); });
      return Promise.resolve(respond(result));
    };
    // Nothing else may send anything either.
    if (win.navigator && win.navigator.sendBeacon) win.navigator.sendBeacon = function () { return false; };
    if (win.XMLHttpRequest) {
      win.XMLHttpRequest.prototype.send = function () { throw new Error('The walk-through makes no network requests.'); };
    }
    if (win.WebSocket) win.WebSocket = function () { throw new Error('The walk-through makes no network requests.'); };
    if (win.EventSource) win.EventSource = function () { throw new Error('The walk-through makes no network requests.'); };

    var doc = win.document;
    function notice() {
      var box = doc.getElementById('replay-notice');
      if (!box) {
        box = doc.createElement('div');
        box.id = 'replay-notice';
        box.setAttribute('role', 'status');
        box.style.cssText = 'position:fixed;left:50%;bottom:1.5rem;transform:translateX(-50%);z-index:2147483000;' +
          'background:#1f2937;color:#fff;padding:.625rem 1rem;border-radius:.5rem;font:14px/1.4 system-ui,sans-serif;' +
          'box-shadow:0 4px 16px rgba(0,0,0,.25);max-width:calc(100vw - 2rem)';
        doc.body.appendChild(box);
      }
      box.textContent = NOTICE;
      box.hidden = false;
      win.clearTimeout(notice.timer);
      notice.timer = win.setTimeout(function () { box.hidden = true; }, 4000);
    }
    // Links to pages that are not published, and forms (the search box, any save): the showcase's refusal, in place.
    doc.addEventListener('click', function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link || link.origin !== win.location.origin) return;
      var where = link.pathname.replace(/\/+$/, '') || '/';
      if (base && where.indexOf(base + '/') !== 0) return;          // a link out of the walk-through
      if (notPublished(base ? where.slice(base.length) : where)) { event.preventDefault(); notice(); }
    }, true);
    doc.addEventListener('submit', function (event) {
      if (event.defaultPrevented) return;      // a page's own script has it (the student box)
      event.preventDefault();
      notice();
    }, false);
    return state;
  }

  var api = { answer: answer, install: install, pathOf: pathOf, param: param, notPublished: notPublished,
              NOT_PUBLISHED: NOT_PUBLISHED, WAIT_MS: WAIT_MS, NOTICE: NOTICE, UPLOADS_CLOSED: UPLOADS_CLOSED };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else install(window);
})();
