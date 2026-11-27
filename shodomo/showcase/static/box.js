// The submission box: the sample gallery's choice, tick-box gating, the submit call, and the waiting pop-up that
// polls the job. The decisions are small pure functions (pollOutcome, retryDelay, describeJob, countText, takeFigure, waitWords, secondsLeft, shouldAnnounce, chosen, focusAfterPick);
// `start` wires them to the page.
(function () {
  'use strict';

  var POLL_MS = 1500;
  var BACKOFF_MS = [1500, 3000, 5000];   // after 1, 2, 3+ failed polls in a row
  var QUIET_AFTER = 3;                   // failed polls in a row before the pop-up says so
  var CYCLE_MS = 6000;                   // one item of the "While you wait" slot at a time: long enough to read a sentence
  var TICK_MS = 250;                     // the count is drawn four times a second, so each number shows for a second, give or take this
  var RISE_S = 10;                       // a poll may raise the count only by more than this
  var ANNOUNCE_MS = 10000;               // the time alone is announced to a screen reader at most this often
  var COPY = {
    generic: 'Something went wrong. Please try again.',
    offline: "We couldn't reach the showcase. Check your connection and try again.",
    lost: "We couldn't find that submission. Please submit again.",
    sending: 'Sending your sketch…',
    checking: 'Checking on your submission…',
    analysing: 'Analysing your sketch…',
    stillWorking: 'Still working…',
    nothing: 'Choose a sketch above or add a file first.',
    selected: 'Selected: ',
    tourBusy: 'Not while your sketch is being checked',
    samplePrefix: 'Sample: '
  };
  var ARROW_KEYS = { ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1, Up: 1, Down: 1, Left: 1, Right: 1 };

  // -- pure ---------------------------------------------------------------------------------------

  /** Delay before the next poll after `failures` failed polls in a row (1, 2, 3, ...). */
  function retryDelay(failures) {
    var i = Math.min(Math.max(failures, 1), BACKOFF_MS.length) - 1;
    return BACKOFF_MS[i];
  }

  /** What one job poll means. `status` is 0 when the request never got an answer; `body` is the parsed JSON
   *  object, or null when the answer was not JSON. Kinds: retry, progress, done, fail. */
  function pollOutcome(status, body) {
    if (status === 0 || status >= 500) return { kind: 'retry' };
    if (status === 404) return { kind: 'fail', message: (body && body.error) || COPY.lost };
    if (status < 200 || status >= 300) return { kind: 'fail', message: (body && body.error) || COPY.generic };
    if (!body) return { kind: 'retry' };   // a 200 that is not ours (a proxy or captive page)
    if (body.state === 'done') return { kind: 'done', submissionId: body.submission_id };
    if (body.state === 'failed') return { kind: 'fail', message: body.error || COPY.generic };
    if (body.state === 'queued' || body.state === 'running') return { kind: 'progress', text: describeJob(body), job: body };
    return { kind: 'retry' };
  }

  /** True when the server's estimate can be shown: a finite number of seconds, not negative. */
  function usableWait(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0;
  }

  /** The time left in words, rounded so that it reads as steady: "a few seconds" under 10 s; "about N seconds" up to
   *  90 s (N up to the next 5 below 30, the next 10 from 30); then "about N minutes" to the nearest half minute. */
  function waitWords(secs) {
    if (!usableWait(secs) || secs < 10) return 'a few seconds';
    if (secs > 600) return 'more than 10 minutes';
    if (secs < 30) return 'about ' + Math.ceil(secs / 5) * 5 + ' seconds';
    if (secs < 90) return 'about ' + Math.ceil(secs / 10) * 10 + ' seconds';
    var halves = Math.round(secs / 30);
    var whole = Math.floor(halves / 2);
    return 'about ' + whole + (halves % 2 ? '\u00BD' : '') + ' minutes';
  }

  /** Seconds left of an estimate of `base` seconds after `elapsedMs`; never below zero. */
  function secondsLeft(base, elapsedMs) {
    return Math.max(0, base - elapsedMs / 1000);
  }

  /** The count shown on the line: "1 min 25 s" from 60 s, "38 seconds" from 6 s, and "Nearly there" at 5 s and under
   *  (never a zero or a negative). The seconds are rounded up, so the count has not reached the next lower number early. */
  function countText(secs) {
    var n = Math.ceil(secs);
    if (!(n > 5)) return 'Nearly there';
    if (n > 600) return 'more than 10 minutes';
    if (n >= 60) return Math.floor(n / 60) + ' min ' + (n % 60) + ' s';
    return n + ' seconds';
  }

  /** The pop-up line and the status-table text for a queued or running job. `secs` is the time left when the page
   *  has been counting down; without it the reply's own `wait_s` is used. `spoken` gives the rounded words a screen
   *  reader is told ("about 40 seconds") in place of the count. With no usable figure the text is just where the job
   *  is, with no time. */
  function describeJob(job, secs, spoken) {
    var left = secs === undefined ? job.wait_s : secs;
    var time = '';
    if (usableWait(left)) {
      var words = spoken ? waitWords(left) : countText(left);
      time = '. ' + words.charAt(0).toUpperCase() + words.slice(1) + '.';
    }
    if (job.state === 'queued') {
      return { line: "You're number " + job.position + ' in line' + time, row: 'In line: number ' + job.position + time };
    }
    var running = COPY.analysing + (time ? ' ' + time.slice(2) : '');
    return { line: running, row: running };
  }

  /** The figure to count down from after a poll. `count` is what the page has counted down to (null: nothing yet),
   *  `server` the reply's figure, `unchanged` whether the reply is the same as the last one (no news). A lower figure
   *  is always taken; a higher one only when it is more than 10 s above the count and is new: smaller rises are
   *  ignored, so 38 never becomes 41. */
  function takeFigure(count, server, unchanged) {
    if (count === null || server <= count) return server;
    return server > count + RISE_S && !unchanged ? server : count;
  }

  /** Whether a message goes to the live region. `prev` is what was last announced (null: nothing yet), `next` what is
   *  shown now ({state, position, words}). A change of state or place is announced at once; the time alone, only when
   *  its words changed and `ANNOUNCE_MS` have passed since the last announcement (`atMs`, `lastMs`). */
  function shouldAnnounce(prev, next, atMs, lastMs) {
    if (!prev) return true;
    if (prev.state !== next.state || prev.position !== next.position) return true;
    return prev.words !== next.words && atMs - lastMs >= ANNOUNCE_MS;
  }

  /** A shuffled copy of `list` (Fisher-Yates); `rand` returns a number in [0, 1), Math.random by default. */
  function shuffled(list, rand) {
    var random = rand || Math.random;
    var out = list.slice();
    for (var i = out.length - 1; i > 0; i -= 1) {
      var j = Math.floor(random() * (i + 1));
      var t = out[i];
      out[i] = out[j];
      out[j] = t;
    }
    return out;
  }

  /** What the form would submit: 'file', 'sample' or null. A file wins (the page never keeps both). */
  function chosen(hasFile, sampleId) {
    if (hasFile) return 'file';
    if (sampleId) return 'sample';
    return null;
  }

  /** Where focus goes after "Use this sketch": the tick box, or Save changes once it is ticked; nowhere when the
   *  choice came from arrow keys moving through the radios (the visitor is still browsing). */
  function focusAfterPick(byArrowKey, agreed) {
    if (byArrowKey) return null;
    return agreed ? 'submit' : 'agree';
  }

  // -- the page -----------------------------------------------------------------------------------

  function start(doc, win) {
    var dialog = doc.getElementById('wait');
    if (!dialog) return null;
    var base = dialog.getAttribute('data-base') || '';
    var line = doc.getElementById('wait-line');
    var stat = doc.getElementById('wait-stat');
    var errorBox = doc.getElementById('wait-error');
    var closeButton = doc.getElementById('wait-close');
    var backgroundButton = doc.getElementById('wait-background');
    var statusText = doc.getElementById('status-text');
    var progress = doc.getElementById('job-progress');
    var progressText = doc.getElementById('job-status');
    var showProgressButton = doc.getElementById('show-progress');
    var form = doc.getElementById('submit-form');
    var agree = doc.getElementById('agree');
    var tokenMeta = doc.querySelector('meta[name="csrf-token"]');
    var buttons = form ? form.querySelectorAll('button[type="submit"]') : [];

    var items = [];
    try {
      var stats = JSON.parse(doc.getElementById('usage-stats').textContent);
      if (stats && Array.isArray(stats.items)) items = shuffled(stats.items);   // each visit reads in its own order
    } catch (e) {
      items = [];
    }

    var announcerIn = doc.getElementById('wait-announce');                 // inside the dialog: heard while it is open
    var announcerOut = doc.getElementById('wait-announce-outside');        // outside it: heard while it is closed
    var announcer = announcerIn || announcerOut;
    // One hidden live region carries the progress messages, so the text on show can move every second without a
    // screen reader reading it out; without it the text itself stays the live region.
    if (announcer) {
      if (line) line.setAttribute('aria-live', 'off');
      if (progressText) progressText.setAttribute('aria-live', 'off');
    }

    var state = {
      busy: false, jobId: null, failures: 0, pollTimer: null, cycleTimer: null, tickTimer: null, statIndex: 0,
      job: null, lastReply: null, deadline: null, announced: null, announcedAt: 0
    };

    // "Show me around" is off while a job is in hand: the tour and the waiting pop-up never share the screen.
    var tourStart = doc.getElementById('tour-start');
    var tourWhy = doc.getElementById('tour-start-why');
    function syncTourButton() {
      if (!tourStart) return;
      tourStart.disabled = state.busy;
      if (state.busy) tourStart.setAttribute('title', COPY.tourBusy);
      else tourStart.removeAttribute('title');
      if (tourWhy) tourWhy.hidden = !state.busy;
    }

    function syncButtons() {
      for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = !(agree && agree.checked) || state.busy;
      syncTourButton();
    }

    // The guided tour (tour.js), if this page has one and it is open: closed before the pop-up opens.
    function closeTour() {
      var tour = win.showcaseTour;
      if (tour && typeof tour.close === 'function') tour.close();
    }

    function setText(el, text) {
      if (el && el.textContent !== text) el.textContent = text;
    }

    function showStat() {
      if (!items.length) {
        stat.hidden = true;
        return;
      }
      var item = items[state.statIndex % items.length];
      if (item.text) {   // a fact: a sentence, no figure
        stat.textContent = '';
        var fact = doc.createElement('span');
        fact.textContent = String(item.text);
        stat.appendChild(fact);
        stat.hidden = false;
        return;
      }
      var value = doc.createElement('strong');
      value.textContent = String(item.value);
      stat.textContent = '';
      if (item.prefix) stat.appendChild(doc.createTextNode(String(item.prefix) + ' '));
      stat.appendChild(value);
      stat.appendChild(doc.createTextNode(' ' + String(item.label)));
      stat.hidden = false;
    }

    function stopCycle() {
      win.clearInterval(state.cycleTimer);
      state.cycleTimer = null;
      win.clearInterval(state.tickTimer);
      state.tickTimer = null;
    }

    function startTick() {
      win.clearInterval(state.tickTimer);
      state.tickTimer = win.setInterval(render, TICK_MS);
      render();   // not a second late: the text may be old if the pop-up was closed
    }

    // The latest reply for the job, shown with the time left counted down from its figure.
    function render() {
      var job = state.job;
      if (!job || state.failures >= QUIET_AFTER) return;
      var now = Date.now();
      var usable = usableWait(job.wait_s) && state.deadline !== null;
      var left = usable ? Math.max(0, (state.deadline - now) / 1000) : undefined;
      var text = describeJob(job, left);
      var spoken = describeJob(job, left, true);
      setText(line, text.line);
      setText(progressText, text.row);
      if (!announcer) return;
      var shown = { state: job.state, position: job.state === 'queued' ? job.position : 0, words: usable ? waitWords(left) : '' };
      if (shouldAnnounce(state.announced, shown, now, state.announcedAt)) {
        state.announced = shown;
        state.announcedAt = now;
        // To exactly one of the two: a modal makes everything outside it inert while it is open.
        var isOpen = !!dialog.open;
        setText(isOpen ? announcerIn : announcerOut, spoken.line);
        setText(isOpen ? announcerOut : announcerIn, '');
      }
    }

    function openModal() {
      closeTour();
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
    }

    function closeModal() {
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    }

    function showRow(on) {
      if (progress) progress.hidden = !on;
      if (statusText) statusText.hidden = on;
    }

    // The pop-up while there is something to wait for (text null: keep the current line).
    function showWaiting(text) {
      if (text) setText(line, text);
      errorBox.hidden = true;
      errorBox.textContent = '';
      closeButton.hidden = true;
      backgroundButton.hidden = false;
      showStat();
      stopCycle();
      state.cycleTimer = win.setInterval(function () { state.statIndex += 1; showStat(); }, CYCLE_MS);
      startTick();
      openModal();
      dialog.focus();
    }

    // Close the pop-up; the job and the polling carry on, and the status table shows where it is.
    function toBackground() {
      stopCycle();
      closeModal();
      showRow(true);
      if (showProgressButton) showProgressButton.focus();
    }

    function endWithError(message) {
      win.clearTimeout(state.pollTimer);
      state.busy = false;
      state.jobId = null;
      state.failures = 0;
      state.job = null;
      showRow(false);
      syncButtons();
      stopCycle();
      setText(line, '');
      errorBox.textContent = message || COPY.generic;
      errorBox.hidden = false;
      backgroundButton.hidden = true;
      closeButton.hidden = false;
      openModal();
      closeButton.focus();
    }

    // After an error: back to the file input, or to the section's toggle if "Add submission" is collapsed.
    function dismissError() {
      closeModal();
      var toggle = doc.getElementById('add-submission-toggle');
      var target = toggle && toggle.getAttribute('aria-expanded') === 'false' ? toggle : (doc.getElementById('file') || agree);
      if (target && typeof target.focus === 'function') target.focus();
    }

    function readResponse(resp) {
      var type = (resp.headers && resp.headers.get('content-type')) || '';
      if (type.indexOf('application/json') === -1) return Promise.resolve({ status: resp.status, body: null });
      return resp.json().then(
        function (body) { return { status: resp.status, body: body && typeof body === 'object' ? body : null }; },
        function () { return { status: resp.status, body: null }; }
      );
    }

    function schedule(ms) {
      win.clearTimeout(state.pollTimer);
      state.pollTimer = win.setTimeout(poll, ms);
    }

    function poll() {
      var jobId = state.jobId;
      if (!jobId) return;
      win.fetch(base + '/student/job/' + encodeURIComponent(jobId), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store'
      }).then(readResponse, function () { return { status: 0, body: null }; }).then(function (answer) {
        if (state.jobId !== jobId) return;
        var outcome = pollOutcome(answer.status, answer.body);
        if (outcome.kind === 'retry') {
          state.failures += 1;
          if (state.failures >= QUIET_AFTER) setText(line, COPY.stillWorking);
          schedule(retryDelay(state.failures));
        } else if (outcome.kind === 'progress') {
          state.failures = 0;
          // The page's count carries on from what it has counted down to; the server's figure takes over only when
          // it is lower or a real correction (takeFigure).
          var now = Date.now();
          var prev = state.job;
          var next = outcome.job;
          // One deadline (the moment the count reaches zero) drives the line; a poll moves it only when its figure is
          // taken and differs from the count by a second or more, so the numbers step evenly across polls.
          if (!usableWait(next.wait_s)) {
            state.deadline = null;
          } else if (!prev || !usableWait(prev.wait_s) || state.deadline === null) {
            state.deadline = now + next.wait_s * 1000;
          } else {
            var counted = Math.max(0, (state.deadline - now) / 1000);
            var last = state.lastReply;
            var unchanged = !!last && last.state === next.state && last.position === next.position &&
              last.wait_s === next.wait_s;
            var figure = takeFigure(counted, next.wait_s, unchanged);
            if (Math.abs(figure - counted) >= 1) state.deadline = now + figure * 1000;
          }
          state.lastReply = { state: outcome.job.state, position: outcome.job.position, wait_s: outcome.job.wait_s };
          state.job = next;
          render();
          schedule(POLL_MS);
        } else if (outcome.kind === 'done') {
          win.clearTimeout(state.pollTimer);
          state.job = null;
          stopCycle();
          win.location.assign(base + '/student/feedback/' + encodeURIComponent(outcome.submissionId));
        } else {
          endWithError(outcome.message);
        }
      });
    }

    function beginJob(jobId) {
      state.jobId = jobId;
      state.failures = 0;
      poll();
    }

    // Leaving the page: no timer is left running. A page kept in the back/forward cache comes back whole, so
    // `pageshow` starts the polling and the countdown again when a job is still in hand.
    win.addEventListener('pagehide', function () {
      win.clearTimeout(state.pollTimer);
      stopCycle();
    });
    win.addEventListener('pageshow', function (event) {
      if (!event || !event.persisted || !state.jobId) return;
      state.job = null;   // time has passed: take the server's figure afresh
      state.deadline = null;
      state.lastReply = null;
      stopCycle();
      if (dialog.open) {
        state.cycleTimer = win.setInterval(function () { state.statIndex += 1; showStat(); }, CYCLE_MS);
        startTick();
      }
      poll();
    });

    closeButton.addEventListener('click', dismissError);
    backgroundButton.addEventListener('click', toBackground);
    if (showProgressButton) {
      showProgressButton.addEventListener('click', function () { showWaiting(null); });
    }
    // Escape: while waiting it sends the pop-up to the background; after an error it closes it.
    dialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      if (state.busy) toBackground();
      else dismissError();
    });
    // However the pop-up closes (a browser may close it on a repeated Escape despite preventDefault), a job still
    // in hand stays visible in the status table.
    dialog.addEventListener('close', function () {
      stopCycle();
      if (state.busy) showRow(true);
    });

    if (form) {
      agree.addEventListener('change', syncButtons);
      var formError = doc.getElementById('form-error');
      var showFormError = function (message) {
        if (!formError) return;
        formError.textContent = message || '';
        formError.hidden = !message;
      };
      // The drop area hides the file input's own text, so the chosen file is shown as a tile inside the box.
      var fileInput = doc.getElementById('file');
      var fileName = doc.getElementById('file-name');
      var fileChosen = doc.getElementById('file-chosen');
      var fileRemove = doc.getElementById('file-remove');
      var manager = doc.getElementById('filemanager');
      // A sample from the gallery is shown as the same kind of tile.
      var sampleChosen = doc.getElementById('sample-chosen');
      var sampleName = doc.getElementById('sample-name');
      var sampleRemove = doc.getElementById('sample-remove');
      var galleryStatus = doc.getElementById('gallery-status');
      var radios = form.querySelectorAll('input[type="radio"][name="sample"]');
      var arrowAt = 0;

      var checkedRadio = function () {
        for (var i = 0; i < radios.length; i += 1) if (radios[i].checked) return radios[i];
        return null;
      };
      var hasFile = function () { return !!(fileInput && fileInput.files && fileInput.files.length); };
      var showChoice = function () {
        var file = hasFile() ? fileInput.files[0] : null;
        var radio = file ? null : checkedRadio();
        setText(fileName, file ? file.name : '');
        if (fileChosen) fileChosen.hidden = !file;
        if (fileRemove) fileRemove.setAttribute('aria-label', file ? 'Remove ' + file.name : 'Remove the file');
        var title = radio ? radio.getAttribute('data-title') || radio.value : '';
        var flag = radio ? radio.getAttribute('data-flag') : null;
        setText(sampleName, radio ? COPY.samplePrefix + title + (flag ? ' (' + flag + ')' : '') : '');
        if (sampleChosen) sampleChosen.hidden = !radio;
        if (sampleRemove) sampleRemove.setAttribute('aria-label', radio ? 'Remove the sample ' + title : 'Remove the sample');
        if (manager) manager.classList.toggle('has-file', !!(file || radio));
        for (var i = 0; i < radios.length; i += 1) {
          var card = radios[i].closest ? radios[i].closest('.card') : null;
          if (card) card.classList.toggle('is-selected', radios[i] === radio);
        }
        if (file || radio) showFormError('');
      };
      var announce = function (text) {
        if (!galleryStatus) return;
        galleryStatus.textContent = '';
        win.setTimeout(function () { galleryStatus.textContent = text; }, 50);
      };
      var clearSample = function () {
        for (var i = 0; i < radios.length; i += 1) radios[i].checked = false;
      };

      for (var r = 0; r < radios.length; r += 1) {
        radios[r].addEventListener('keydown', function (event) {
          if (ARROW_KEYS[event.key]) arrowAt = Date.now();
        });
        radios[r].addEventListener('change', function (event) {
          var radio = event.currentTarget;
          if (!radio.checked) return;
          if (fileInput) fileInput.value = '';       // a sample replaces any chosen file
          showChoice();
          announce(COPY.selected + (radio.getAttribute('data-title') || radio.value));
          var where = focusAfterPick(Date.now() - arrowAt < 500, agree.checked);
          var target = where === 'submit' ? doc.getElementById('submit-file') : where === 'agree' ? agree : null;
          if (target) {
            try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
            var box = doc.getElementById('agree-box') || target;
            if (typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center' });
          }
        });
      }
      if (fileInput && fileName) {
        fileInput.addEventListener('change', function () {
          if (hasFile()) clearSample();               // a file replaces any chosen sample
          showChoice();
        });
        if (fileRemove) {
          fileRemove.addEventListener('click', function () {
            fileInput.value = '';
            showChoice();
            fileInput.focus();
          });
        }
        // A file dragged over the box: Moodle outlines the drop area.
        var dragging = function (on) { return function () { if (manager) manager.classList.toggle('is-dragover', on); }; };
        fileInput.addEventListener('dragenter', dragging(true));
        fileInput.addEventListener('dragleave', dragging(false));
        fileInput.addEventListener('drop', dragging(false));
      }
      if (sampleRemove) {
        sampleRemove.addEventListener('click', function () {
          clearSample();
          showChoice();
          announce('No sketch selected');
          if (fileInput) fileInput.focus();
        });
      }
      showChoice();   // a reload may have kept the earlier choice
      // "Add submission" collapses and expands; without script it stays open.
      var toggle = doc.getElementById('add-submission-toggle');
      var section = toggle && doc.getElementById(toggle.getAttribute('aria-controls'));
      if (toggle && section) {
        toggle.addEventListener('click', function () {
          var open = toggle.getAttribute('aria-expanded') !== 'true';
          toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
          section.hidden = !open;
        });
      }
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (!agree.checked || state.busy) return;
        var radio = checkedRadio();
        var what = chosen(hasFile(), radio && radio.value);
        if (!what) {
          showFormError(COPY.nothing);
          return;
        }
        showFormError('');
        var data = new win.FormData(form);
        data.delete('sample');
        if (what === 'sample') {
          data.delete('file');
          data.set('sample', radio.value);
        }
        var headers = { Accept: 'application/json' };
        if (tokenMeta) headers['X-CSRFToken'] = tokenMeta.content;
        state.busy = true;
        syncButtons();
        setText(progressText, COPY.sending);
        showWaiting(COPY.sending);
        win.fetch(form.action, { method: 'POST', body: data, headers: headers, credentials: 'same-origin' })
          .then(readResponse, function () { return null; })
          .then(function (answer) {
            if (answer === null) return endWithError(COPY.offline);
            if (answer.status !== 202 || !answer.body || !answer.body.job) {
              return endWithError(answer.body && answer.body.error);
            }
            beginJob(answer.body.job);
          });
      });
    }

    var resume = dialog.getAttribute('data-job');
    if (resume) {
      state.busy = true;
      syncTourButton();
      showRow(true);
      showWaiting(COPY.checking);
      beginJob(resume);
    }
    syncButtons();
    return state;
  }

  var api = {
    pollOutcome: pollOutcome, retryDelay: retryDelay, shuffled: shuffled, CYCLE_MS: CYCLE_MS, describeJob: describeJob, countText: countText, takeFigure: takeFigure, waitWords: waitWords, secondsLeft: secondsLeft,
    shouldAnnounce: shouldAnnounce,
    chosen: chosen, focusAfterPick: focusAfterPick, start: start
  };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else start(document, window);
})();
