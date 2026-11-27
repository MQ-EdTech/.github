// A guided tour: a dimmed page with a cut-out round one element at a time, and a caption card beside it.
// No dependencies, no innerHTML, no inline style attributes (positions go through the CSSOM).
//
// A page opts in with a JSON block of steps and, optionally, a button that starts the tour:
//   <script type="application/json" id="tour-steps" data-storage-key="site.tour.page.v1"
//           data-start-button="tour-start" data-block="#wait[open]">[{"target": "#a", "title": "…", "body": "…"}]</script>
// - data-storage-key: localStorage key; the tour starts by itself once, until it has been closed on this browser.
// - data-start-button: the id of a button that starts it again at any time.
// - data-block: a selector; while anything matches it, the tour does not start (by itself or from the button).
// - data-return-focus: where focus goes when a tour that no button opened closes (default: main).
// - data-top-clear: a fixed or sticky header (a selector); targets are scrolled to just below it, not under it.
// - data-next-url: a path on this site; Next on the last step closes the tour and loads it (a tour across pages).
// - data-walk: the name of a query parameter that brought the visitor here in such a tour: the tour starts whatever
//   data-storage-key says, and the parameter is taken out of the address so a reload or Back does not resume it.
// - data-count-before / data-count-after: steps of a tour across pages shown on earlier and later pages, so the
//   counter reads across the whole tour ("2 of 4").
// A step whose target is missing or not visible is skipped, unless its `fallback` selector is shown, which is then
// lit instead. A step may name, as `reveal`, a Bootstrap tab trigger
// to show while the step is open (its target is usually that trigger). A step may also name, as `open`, a closed
// <details> that holds its target: the step counts as shown when that is shown and the target is inside it, and the
// tour opens it before showing the step (and leaves it open afterwards, as a visitor who opened it would).
// A step may instead point inside a same-origin <iframe>: its `target` is the frame and `inFrame` names the part in
// the frame's document: {selector, text, up, skip, span}. The part is the first element matching `selector` whose
// text (whitespace squashed) is exactly `text`, if given; then `up` parents up and `skip` element siblings on; the
// lit area runs over it and the `span` - 1 element siblings after it. The step counts as shown when the frame is
// shown and has loaded and the part has a size; the tour scrolls the frame to the part, and lights it at the frame's
// place on the page plus its place in the frame. A page with such steps tries to start once more when the frame has
// loaded, and its start button unfolds a closed <details> holding the frame. When the tour closes, each frame it
// pointed into is laid out afresh (see relayFrames). (`open`, `reveal` and `fallback` do not apply to an inFrame
// step.)
//
// The decisions are small pure functions (visibleSteps, shouldOpen, transition, counter, nextLabel, localPath,
// withoutParam, placement, scrollGoal, shouldAutoStart, unionRect, frameRect, frameScrollGoal); `start` wires them
// to the page. Under Node they are
// exported for tests.
(function () {
  'use strict';

  var GAP = 12;          // between the target and the caption
  var EDGE = 16;         // the caption never comes closer than this to the viewport's edge
  var PAD = 6;           // the cut-out's margin round the target
  var NARROW = 600;      // below this width the caption sits below the target (or above it), full width
  var TOP_CLEAR = 24;    // where a target's top lands when it is scrolled to the top of the screen
  var FRAME_TOP = 8;     // where a part's top lands when the tour scrolls a frame to it

  // -- pure ---------------------------------------------------------------------------------------

  /** The steps that can be shown: those whose target `isShown(selector)` says is present and visible. A step whose
   *  target is not shown but whose `fallback` is comes back with the fallback as its target. A step whose target is
   *  folded away in its `open` container counts when the container is shown and `isInside(target, open)` says the
   *  target is really in it (a missing target is never shown: the tour would have nothing to point at). A step
   *  pointing inside a frame (`inFrame`) counts only when `isInFrame(step)` says its part is there. */
  function visibleSteps(steps, isShown, isInside, isInFrame) {
    var out = [];
    for (var i = 0; i < (steps || []).length; i += 1) {
      var step = steps[i];
      if (!step || typeof step.target !== 'string' || typeof step.title !== 'string') continue;
      if (isFrameStep(step)) {
        if (typeof isInFrame === 'function' && isInFrame(step)) out.push(step);
        continue;
      }
      if (isShown(step.target)) {
        out.push(step);
      } else if (typeof step.open === 'string' && typeof isInside === 'function' && isShown(step.open) &&
                 isInside(step.target, step.open)) {
        out.push(step);
      } else if (typeof step.fallback === 'string' && isShown(step.fallback)) {
        out.push({ target: step.fallback, title: step.title, body: step.body, reveal: step.reveal });
      }
    }
    return out;
  }

  /** Whether a step points inside a frame. */
  function isFrameStep(step) {
    return !!step && typeof step.inFrame === 'object' && step.inFrame !== null && typeof step.inFrame.selector === 'string';
  }

  /** The smallest rectangle round `rects` ({top, left, width, height} each); null for none. */
  function unionRect(rects) {
    if (!rects || !rects.length) return null;
    var top = Infinity, left = Infinity, bottom = -Infinity, right = -Infinity;
    for (var i = 0; i < rects.length; i += 1) {
      var r = rects[i];
      top = Math.min(top, r.top);
      left = Math.min(left, r.left);
      bottom = Math.max(bottom, r.top + r.height);
      right = Math.max(right, r.left + r.width);
    }
    return { top: top, left: left, width: right - left, height: bottom - top };
  }

  /** A part's rectangle in the page's viewport: `inner` (in the frame's own viewport) moved by the frame's content
   *  box `frame` (in the page's viewport), and clipped to it, so nothing outside what the frame shows is lit. */
  function frameRect(frame, inner) {
    var top = Math.max(frame.top + inner.top, frame.top);
    var left = Math.max(frame.left + inner.left, frame.left);
    var bottom = Math.min(frame.top + inner.top + inner.height, frame.top + frame.height);
    var right = Math.min(frame.left + inner.left + inner.width, frame.left + frame.width);
    return { top: top, left: left, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) };
  }

  /** How far to scroll a frame (`height` tall) so a part (`inner`, in the frame's viewport) is in view in it: nothing
   *  when it is all in view, else its top near the frame's top. */
  function frameScrollGoal(inner, height) {
    if (inner.top >= 0 && inner.top + inner.height <= height) return 0;
    return Math.round(inner.top - FRAME_TOP);
  }

  /** Whether the tour opens `el` for a step: only a <details> that is closed. */
  function shouldOpen(el) {
    return !!el && el.tagName === 'DETAILS' && !el.open;
  }

  /** The tour's next state after `action` (next, back, skip, escape, done) with `count` steps.
   *  State: {index, open}. Next past the last step closes it as done; back at the first stays. */
  function transition(state, action, count) {
    if (!state.open) return state;
    if (action === 'skip' || action === 'escape') return { index: state.index, open: false, finished: false };
    if (action === 'next' || action === 'done') {
      if (state.index + 1 >= count) return { index: state.index, open: false, finished: true };
      return { index: state.index + 1, open: true };
    }
    if (action === 'back') return { index: Math.max(0, state.index - 1), open: true };
    return state;
  }

  /** The caption's label: "2 of 5"; across pages, counting `before` and `after` steps on the other pages. */
  function counter(index, count, before, after) {
    var b = before > 0 ? before : 0;
    var a = after > 0 ? after : 0;
    return (b + index + 1) + ' of ' + (b + count + a);
  }

  /** The label of the forward button: Done on the last step, unless the tour goes on to another page. */
  function nextLabel(last, goesOn) {
    return last && !goesOn ? 'Done' : 'Next';
  }

  /** `url` if it is a path on this site ("/db/student/3?tour=database"), else ''. */
  function localPath(url) {
    if (typeof url !== 'string' || !/^\/(?![\/\\])[^\s\\]*$/.test(url)) return '';
    return url;
  }

  /** A query string (location.search) without the parameter `name`: "?q=1&tour=x" -> "?q=1". */
  function withoutParam(search, name) {
    var kept = [];
    var parts = String(search || '').replace(/^\?/, '').split('&');
    for (var i = 0; i < parts.length; i += 1) {
      if (parts[i] && parts[i].split('=')[0] !== name) kept.push(parts[i]);
    }
    return kept.length ? '?' + kept.join('&') : '';
  }

  /** The cut-out: the target's rectangle plus a margin, clipped to the viewport. */
  function spotRect(target, viewport) {
    var top = Math.min(Math.max(target.top - PAD, 0), viewport.height);
    var left = Math.min(Math.max(target.left - PAD, 0), viewport.width);
    var bottom = Math.min(target.top + target.height + PAD, viewport.height);
    var right = Math.min(target.left + target.width + PAD, viewport.width);
    return { top: top, left: left, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) };
  }

  /** The part of a target to light: all of it, or, when it is too tall to show beside its caption, its top part
   *  (a band near the top of the screen, at least 120 px), so something is always visibly picked out. */
  function focusRect(target, viewport, captionHeight, topClear) {
    var room = Math.max(viewport.height - captionHeight - 2 * GAP - 2 * EDGE - (topClear || TOP_CLEAR), 120);
    if (target.height <= room) return { top: target.top, left: target.left, width: target.width, height: target.height };
    return { top: target.top, left: target.left, width: target.width, height: room };
  }

  /** Where the caption goes, given the viewport, the target's rectangle (viewport coordinates) and the caption's
   *  size. Phones: below the target, else above it, else pinned to the bottom of the screen. Wider: to the right,
   *  the left, below, above, else pinned to the bottom. Returns {top, left, side}. */
  function placement(viewport, target, caption) {
    var place = choosePlacement(viewport, target, caption);
    // Whatever the side, the caption stays on screen.
    place.top = Math.max(EDGE, Math.min(place.top, viewport.height - caption.height - EDGE));
    place.left = Math.max(EDGE, Math.min(place.left, viewport.width - caption.width - EDGE));
    return place;
  }

  function choosePlacement(viewport, target, caption) {
    var w = viewport.width;
    var h = viewport.height;
    var spot = spotRect(target, viewport);
    var below = h - (spot.top + spot.height) - GAP - EDGE;
    var above = spot.top - GAP - EDGE;
    var clampLeft = function (x) { return Math.max(EDGE, Math.min(x, w - caption.width - EDGE)); };
    var centredLeft = clampLeft(target.left + target.width / 2 - caption.width / 2);
    var clampTop = function (y) { return Math.max(EDGE, Math.min(y, h - caption.height - EDGE)); };
    var pinned = { top: Math.max(EDGE, h - caption.height - EDGE), left: clampLeft((w - caption.width) / 2), side: 'pinned' };
    if (w < NARROW) {
      if (below >= caption.height) return { top: spot.top + spot.height + GAP, left: clampLeft(EDGE), side: 'below' };
      if (above >= caption.height) return { top: spot.top - GAP - caption.height, left: clampLeft(EDGE), side: 'above' };
      return pinned;
    }
    var right = w - (spot.left + spot.width) - GAP - EDGE;
    var left = spot.left - GAP - EDGE;
    if (right >= caption.width) return { top: clampTop(spot.top), left: spot.left + spot.width + GAP, side: 'right' };
    if (left >= caption.width) return { top: clampTop(spot.top), left: spot.left - GAP - caption.width, side: 'left' };
    if (below >= caption.height) return { top: spot.top + spot.height + GAP, left: centredLeft, side: 'below' };
    if (above >= caption.height) return { top: spot.top - GAP - caption.height, left: centredLeft, side: 'above' };
    return pinned;
  }

  /** How far to scroll (a change to scrollY) so the target and its caption can both be seen; `target` is in
   *  viewport coordinates. Nothing when the target is in view with room beside it for the caption. Otherwise
   *  phones bring the target's top near the top of the screen (the caption goes below it, or is pinned to the
   *  bottom over a tall target); wider screens centre the target, or bring a tall one's top near the top. */
  function scrollGoal(viewport, target, captionHeight, topClear) {
    var h = viewport.height;
    var clear = topClear || TOP_CLEAR;
    var inView = target.top >= Math.max(EDGE, clear - TOP_CLEAR + EDGE) + PAD && target.top + target.height <= h - EDGE - PAD;
    var narrow = viewport.width < NARROW;
    var roomBelow = h - (target.top + target.height + PAD) - GAP - EDGE >= captionHeight;
    var roomAbove = target.top - PAD - GAP - EDGE >= captionHeight;
    if (inView && (!narrow || roomBelow || roomAbove)) return 0;
    var wanted = clear;
    if (!narrow && target.height + 2 * PAD <= h - 2 * EDGE) wanted = (h - target.height) / 2;
    return Math.round(target.top - wanted);
  }

  /** Whether the tour starts by itself: not seen before (or the visitor is in a tour across pages), nothing blocking
   *  it, and steps to show. */
  function shouldAutoStart(seen, blocked, count, walking) {
    return (!seen || !!walking) && !blocked && count > 0;
  }

  // -- the page -----------------------------------------------------------------------------------

  function readStorage(win, key) {
    try { return win.localStorage.getItem(key); } catch (e) { return null; }
  }

  function writeStorage(win, key, value) {
    try { win.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  function make(doc, tag, className, text) {
    var el = doc.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function start(doc, win, options) {
    var source = doc.getElementById((options && options.stepsId) || 'tour-steps');
    if (!source) return null;
    var steps;
    try {
      steps = JSON.parse(source.textContent);
    } catch (e) {
      return null;
    }
    if (!Array.isArray(steps)) return null;
    var key = source.getAttribute('data-storage-key') || '';
    var blockSelector = source.getAttribute('data-block') || '';
    var startButton = doc.getElementById(source.getAttribute('data-start-button') || '');
    var reduced = !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);

    var returnFocus = source.getAttribute('data-return-focus') || '';
    var topClearSelector = source.getAttribute('data-top-clear') || '';
    var nextUrl = localPath(source.getAttribute('data-next-url'));
    var walkParam = source.getAttribute('data-walk') || '';
    var countBefore = parseInt(source.getAttribute('data-count-before'), 10) || 0;
    var countAfter = parseInt(source.getAttribute('data-count-after'), 10) || 0;

    // Where a target's top may go: below a visible fixed or sticky header, if the page names one.
    function topClear() {
      var header = null;
      try { header = topClearSelector ? doc.querySelector(topClearSelector) : null; } catch (e) { header = null; }
      if (!header) return TOP_CLEAR;
      var rect = header.getBoundingClientRect();
      var style = win.getComputedStyle ? win.getComputedStyle(header) : null;
      var pinned = style && (style.position === 'fixed' || style.position === 'sticky');
      return pinned && rect.height > 0 && rect.bottom > 0 ? Math.round(rect.bottom) + TOP_CLEAR : TOP_CLEAR;
    }

    // Shown: present, not inside [hidden], with a size, and at least partly within the screen's width (an off-canvas
    // menu is not shown). Being above or below the screen is fine: the tour scrolls to it.
    var isShown = function (selector) {
      var el;
      try { el = doc.querySelector(selector); } catch (e) { return false; }
      if (!el || el.closest('[hidden]')) return false;
      var rect = el.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      if (rect.right <= 0 || rect.left >= (win.innerWidth || doc.documentElement.clientWidth)) return false;
      var style = win.getComputedStyle ? win.getComputedStyle(el) : null;
      return !style || style.visibility !== 'hidden';
    };
    // In: the target is present and inside the container (a closed <details> that the tour would open).
    var isInside = function (target, container) {
      var box, el;
      try { box = doc.querySelector(container); el = doc.querySelector(target); } catch (e) { return false; }
      return !!(box && el && box !== el && box.contains(el));
    };
    // A frame step's frame, if it is an <iframe> whose document has loaded (and can be read: same origin).
    function frameOf(step) {
      var el = null;
      try { el = doc.querySelector(step.target); } catch (e) { el = null; }
      return el && el.tagName === 'IFRAME' ? el : null;
    }
    function frameDocument(frame) {
      var fdoc = null;
      try { fdoc = frame.contentDocument; } catch (e) { fdoc = null; }
      return fdoc && fdoc.readyState === 'complete' && fdoc.body ? fdoc : null;
    }
    // The elements a frame step lights, in the frame's document (see inFrame above), or null.
    function partOf(step) {
      var frame = frameOf(step);
      var fdoc = frame && frameDocument(frame);
      if (!fdoc) return null;
      var spec = step.inFrame;
      var list;
      try { list = fdoc.querySelectorAll(spec.selector); } catch (e) { return null; }
      var el = null;
      for (var i = 0; i < list.length && !el; i += 1) {
        var text = String(list[i].textContent || '').replace(/\s+/g, ' ').trim();
        if (typeof spec.text !== 'string' || text === spec.text) el = list[i];
      }
      for (var u = 0; el && u < (spec.up || 0); u += 1) el = el.parentElement;
      for (var k = 0; el && k < (spec.skip || 0); k += 1) el = el.nextElementSibling;
      if (!el) return null;
      var out = [el];
      for (var n = 1; n < (spec.span || 1); n += 1) {
        var next = out[out.length - 1].nextElementSibling;
        if (!next) break;
        out.push(next);
      }
      return out;
    }
    // The part's rectangle in the frame's own viewport.
    function partRect(part) {
      var rects = [];
      for (var i = 0; i < part.length; i += 1) rects.push(part[i].getBoundingClientRect());
      return unionRect(rects);
    }
    // The frame's content box in the page's viewport.
    function frameBox(frame) {
      var box = frame.getBoundingClientRect();
      return { top: box.top + (frame.clientTop || 0), left: box.left + (frame.clientLeft || 0),
               width: frame.clientWidth || box.width, height: frame.clientHeight || box.height };
    }
    // The closed <details> elements holding `el`. (A browser still measures what a closed <details> hides.)
    function foldedIn(el) {
      var out = [];
      var box = el && typeof el.closest === 'function' ? el.closest('details') : null;
      while (box) {
        if (!box.open) out.push(box);
        var up = box.parentElement || box.parentNode;
        box = up && typeof up.closest === 'function' ? up.closest('details') : null;
      }
      return out;
    }
    // Shown: the frame is shown, not folded away, and its part is there with a size.
    var isInFrame = function (step) {
      if (!isShown(step.target) || foldedIn(frameOf(step)).length) return false;
      var part = partOf(step);
      var rect = part && partRect(part);
      return !!rect && rect.width > 0 && rect.height > 0;
    };
    var shownSteps = function () { return visibleSteps(steps, isShown, isInside, isInFrame); };
    var frameSteps = [];
    for (var f = 0; f < steps.length; f += 1) if (isFrameStep(steps[f])) frameSteps.push(steps[f]);

    var isBlocked = function () {
      if (!blockSelector) return false;
      try { return !!doc.querySelector(blockSelector); } catch (e) { return false; }
    };

    var tour = null;       // the open tour's state and elements
    var dismissed = false;

    function viewport() {
      var vv = win.visualViewport;
      return { width: vv ? vv.width : win.innerWidth, height: vv ? vv.height : win.innerHeight };
    }

    function setBox(el, box) {
      el.style.setProperty('top', box.top + 'px');
      el.style.setProperty('left', box.left + 'px');
      if (box.width !== undefined) el.style.setProperty('width', box.width + 'px');
      if (box.height !== undefined) el.style.setProperty('height', box.height + 'px');
    }

    function targetOf(step) {
      try { return doc.querySelector(step.target); } catch (e) { return null; }
    }

    // Whether a step still has something to point at.
    function present(step) {
      return isFrameStep(step) ? !!partOf(step) : !!targetOf(step);
    }

    // The step's rectangle in the page's viewport: its target's, or its part's inside the frame.
    function rectOf(step) {
      if (!isFrameStep(step)) {
        var target = targetOf(step);
        return target ? target.getBoundingClientRect() : null;
      }
      var frame = frameOf(step);
      var part = frame && partOf(step);
      return part ? frameRect(frameBox(frame), partRect(part)) : null;
    }

    // The part of the target that is lit: all of it, or the top of a target too tall to show with its caption.
    function litRect(rect) {
      return focusRect(rect, viewport(), tour.caption.offsetHeight, topClear());
    }

    function position() {
      if (!tour) return;
      var raw = rectOf(tour.steps[tour.state.index]);
      if (!raw) return;
      var vp = viewport();
      var rect = litRect(raw);
      setBox(tour.spot, spotRect(rect, vp));
      var caption = { width: tour.caption.offsetWidth, height: tour.caption.offsetHeight };
      var place = placement(vp, rect, caption);
      setBox(tour.caption, { top: place.top, left: place.left });
      tour.caption.setAttribute('data-side', place.side);
    }

    function schedule() {
      if (!tour || tour.frame) return;
      tour.frame = win.requestAnimationFrame(function () {
        if (!tour) return;
        tour.frame = 0;
        position();
      });
    }

    // Everything but the tour is made inert while it is open: `inert` where supported, and aria-hidden plus a focus
    // trap as the fallback. Only what this tour changed is put back, whichever way it closes.
    function makePageInert(state) {
      var children = doc.body.children;
      for (var i = 0; i < children.length; i += 1) {
        var el = children[i];
        if (el === state.root || el.tagName === 'SCRIPT') continue;
        state.inerted.push({ el: el, inert: el.hasAttribute('inert'), hidden: el.getAttribute('aria-hidden') });
        el.setAttribute('inert', '');
        if (!('inert' in el)) el.setAttribute('aria-hidden', 'true');
      }
    }

    function restorePage(state) {
      for (var j = 0; j < state.inerted.length; j += 1) {
        var item = state.inerted[j];
        if (!item.inert) item.el.removeAttribute('inert');
        if (item.hidden === null) item.el.removeAttribute('aria-hidden');
        else item.el.setAttribute('aria-hidden', item.hidden);
      }
      state.inerted = [];
    }

    function focusables() {
      return tour ? tour.caption.querySelectorAll('button:not([hidden])') : [];
    }

    function onKeydown(event) {
      if (!tour) return;
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        go('escape');
        return;
      }
      if (event.key !== 'Tab') return;
      var items = focusables();
      if (!items.length) return;
      var first = items[0];
      var last = items[items.length - 1];
      var active = doc.activeElement;
      if (!tour.caption.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === tour.title)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    function onPagehide() { teardown(); }

    // Scroll the frame a step points into so its part is in view there (at once: the page is scrolled after it).
    function scrollFrame(step) {
      if (!isFrameStep(step)) return;
      var frame = frameOf(step);
      var part = frame && partOf(step);
      if (!part) return;
      var delta = frameScrollGoal(partRect(part), frameBox(frame).height);
      try {
        if (delta) frame.contentWindow.scrollBy({ top: delta, left: 0, behavior: 'auto' });
      } catch (e) { /* the step is lit where the part is */ }
    }

    function scrollToStep(step) {
      var raw = rectOf(step);
      if (!raw) return;
      var delta = scrollGoal(viewport(), litRect(raw), tour.caption.offsetHeight, topClear());
      if (delta) win.scrollBy({ top: delta, left: 0, behavior: reduced ? 'auto' : 'smooth' });
    }

    // Show the Bootstrap tab a step names (Majordomo's pages load Bootstrap); nothing if there is none.
    function reveal(step) {
      if (typeof step.reveal !== 'string') return;
      var trigger = null;
      try { trigger = doc.querySelector(step.reveal); } catch (e) { trigger = null; }
      var Tab = win.bootstrap && win.bootstrap.Tab;
      if (!trigger || !Tab || typeof Tab.getOrCreateInstance !== 'function') return;
      try { Tab.getOrCreateInstance(trigger).show(); } catch (e) { /* the step is shown without it */ }
    }

    // Open the closed <details> a step's target is folded away in, so there is something to point at.
    function openDetails(step) {
      if (typeof step.open !== 'string') return;
      var el = null;
      try { el = doc.querySelector(step.open); } catch (e) { el = null; }
      if (shouldOpen(el)) el.open = true;
    }

    function render() {
      var step = tour.steps[tour.state.index];
      var count = tour.steps.length;
      var last = tour.state.index === count - 1;
      openDetails(step);
      reveal(step);
      if (!present(step)) {        // nothing to point at after all: never leave the page inert behind a lost caption
        close(false, false);
        return;
      }
      tour.count.textContent = counter(tour.state.index, count, countBefore, countAfter);
      tour.title.textContent = step.title;
      tour.body.textContent = step.body || '';
      tour.back.hidden = tour.state.index === 0;
      tour.next.textContent = nextLabel(last, !!nextUrl);
      scrollFrame(step);
      position();
      scrollToStep(step);
      position();
      try { tour.title.focus({ preventScroll: true }); } catch (e) { tour.title.focus(); }   // a screen reader hears the step
    }

    // Remove the tour and everything it changed. Safe to call at any time, any number of times.
    function teardown() {
      var state = tour;
      if (!state) return null;
      tour = null;
      try {
        win.cancelAnimationFrame(state.frame);
        win.removeEventListener('resize', schedule);
        win.removeEventListener('scroll', schedule, true);
        win.removeEventListener('orientationchange', schedule);
        win.removeEventListener('pagehide', onPagehide);
        if (win.visualViewport) {
          win.visualViewport.removeEventListener('resize', schedule);
          win.visualViewport.removeEventListener('scroll', schedule);
        }
        doc.removeEventListener('keydown', onKeydown, true);
        for (var i = 0; i < state.frameWindows.length; i += 1) {
          try { state.frameWindows[i].removeEventListener('scroll', schedule); } catch (e) { /* gone with its frame */ }
        }
      } finally {
        restorePage(state);
        if (state.root.parentNode) state.root.parentNode.removeChild(state.root);
        relayFrames(state.frameElements);
      }
      return state;
    }

    // Chrome: what a frame paints while the page round it is inert (the tour scrolled it) stays deaf to the mouse
    // wheel after `inert` is removed, so the frame could no longer be scrolled with a wheel or trackpad. Taking the
    // frame out of the layout and back, in one go (nothing is painted in between, its document and scroll position
    // are kept), makes the browser paint it afresh.
    function relayFrames(frames) {
      for (var i = 0; i < (frames || []).length; i += 1) {
        var el = frames[i];
        try {
          var value = el.style.getPropertyValue('display');
          var priority = el.style.getPropertyPriority('display');
          el.style.setProperty('display', 'none');
          el.getBoundingClientRect();
          if (value) el.style.setProperty('display', value, priority);
          else el.style.removeProperty('display');
        } catch (e) { /* the frame is gone, or as it was */ }
      }
    }

    function fallbackFocus() {
      var el = null;
      try { el = returnFocus ? doc.querySelector(returnFocus) : null; } catch (e) { el = null; }
      el = el || doc.querySelector('main');
      if (el && !el.hasAttribute('tabindex') && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
        el.setAttribute('tabindex', '-1');
      }
      return el;
    }

    // Close it. `record`: remember on this browser that it was seen (not when something else closed it).
    function close(finished, record) {
      var state = teardown();
      if (!state) return;
      if (record && key) writeStorage(win, key, finished ? 'done' : 'skipped');
      dismissed = dismissed || record;
      var target = state.opener && doc.contains(state.opener) && !state.opener.disabled ? state.opener : fallbackFocus();
      if (target && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      }
    }

    function go(action) {
      var next = transition(tour.state, action, tour.steps.length);
      if (!next.open) {
        close(!!next.finished, true);
        if (next.finished && nextUrl) win.location.assign(nextUrl);     // on to the tour's next page
        return;
      }
      tour.state = next;
      try {
        render();
      } catch (e) {
        close(false, false);     // never leave the page inert
        throw e;
      }
    }

    function button(text, className) {
      var b = make(doc, 'button', 'tour-btn ' + className, text);
      b.type = 'button';
      return b;
    }

    // Open it, unless it is open already, something blocks it (a job in hand, a pop-up) or there is nothing to show.
    // Unfold any closed <details> holding a frame that steps point into; whether one was unfolded.
    function unfoldFrames() {
      var changed = false;
      for (var i = 0; i < frameSteps.length; i += 1) {
        var folded = foldedIn(frameOf(frameSteps[i]));
        for (var j = 0; j < folded.length; j += 1) {
          if (shouldOpen(folded[j])) {
            folded[j].open = true;
            changed = true;
          }
        }
      }
      return changed;
    }

    function open(opener) {
      if (tour || isBlocked()) return false;
      var shown = shownSteps();
      // Asked for from the button with the feedback folded away: unfold it, then look again.
      if (!shown.length && opener && unfoldFrames()) shown = shownSteps();
      if (!shown.length) return false;
      var root = make(doc, 'div', 'tour');
      var shield = make(doc, 'div', 'tour-shield');
      var spot = make(doc, 'div', 'tour-spot');
      var caption = make(doc, 'div', 'tour-caption');
      caption.setAttribute('role', 'dialog');
      caption.setAttribute('aria-modal', 'true');
      caption.setAttribute('aria-labelledby', 'tour-title');
      caption.setAttribute('aria-describedby', 'tour-body');
      var count = make(doc, 'p', 'tour-count');
      var title = make(doc, 'h2', 'tour-title');
      title.id = 'tour-title';
      title.setAttribute('tabindex', '-1');
      var body = make(doc, 'p', 'tour-body');
      body.id = 'tour-body';
      var buttons = make(doc, 'div', 'tour-buttons');
      var skip = button('Skip tour', 'tour-skip');
      var back = button('Back', 'tour-back');
      var next = button('Next', 'tour-next');
      buttons.appendChild(skip);
      buttons.appendChild(back);
      buttons.appendChild(next);
      caption.appendChild(count);
      caption.appendChild(title);
      caption.appendChild(body);
      caption.appendChild(buttons);
      root.appendChild(shield);
      root.appendChild(spot);
      root.appendChild(caption);

      var active = doc.activeElement;
      tour = {
        steps: shown, state: { index: 0, open: true }, root: root, spot: spot, caption: caption, count: count,
        title: title, body: body, back: back, next: next, frame: 0, inerted: [], frameWindows: [], frameElements: [],
        opener: opener || (active && active !== doc.body ? active : null)
      };
      try {
        doc.body.appendChild(root);
        skip.addEventListener('click', function () { go('skip'); });
        back.addEventListener('click', function () { go('back'); });
        next.addEventListener('click', function () { go('next'); });
        makePageInert(tour);
        doc.addEventListener('keydown', onKeydown, true);
        win.addEventListener('resize', schedule);
        win.addEventListener('scroll', schedule, true);
        win.addEventListener('orientationchange', schedule);
        win.addEventListener('pagehide', onPagehide);
        if (win.visualViewport) {
          win.visualViewport.addEventListener('resize', schedule);
          win.visualViewport.addEventListener('scroll', schedule);
        }
        for (var i = 0; i < shown.length; i += 1) {      // a frame scrolling moves its parts: follow them
          var frame = isFrameStep(shown[i]) ? frameOf(shown[i]) : null;
          var fwin = frame ? frame.contentWindow : null;
          if (frame && tour.frameElements.indexOf(frame) < 0) tour.frameElements.push(frame);
          if (fwin && tour.frameWindows.indexOf(fwin) < 0) {
            fwin.addEventListener('scroll', schedule);
            tour.frameWindows.push(fwin);
          }
        }
        render();
      } catch (e) {
        close(false, false);     // never leave the page inert
        throw e;
      }
      return true;
    }

    // Brought here by a tour across pages: take its marker out of the address, so the tour is never resumed by a
    // reload or by Back once it has been left.
    var walking = !!walkParam;
    if (walking) {
      try {
        var search = withoutParam(win.location.search, walkParam);
        if (search !== win.location.search) {
          win.history.replaceState(win.history.state, '', win.location.pathname + search + win.location.hash);
        }
      } catch (e) { /* the address keeps the marker; the tour still works */ }
    }

    if (startButton) startButton.addEventListener('click', function () { open(startButton); });
    var seen = key ? readStorage(win, key) !== null : false;
    var autoStarted = false;
    function autoStart() {
      if (autoStarted || tour || dismissed) return;
      if (shouldAutoStart(seen, isBlocked(), shownSteps().length, walking)) {
        autoStarted = true;
        open(null);
      }
    }
    autoStart();
    // Steps inside a frame have nothing to point at until it has loaded: try again then (once it has started, never).
    var listened = [];
    for (var g = 0; g < frameSteps.length; g += 1) {
      var frameEl = frameOf(frameSteps[g]);
      if (frameEl && listened.indexOf(frameEl) < 0) {
        frameEl.addEventListener('load', autoStart);
        listened.push(frameEl);
      }
    }

    return {
      open: open,
      // Close it from outside (the page is about to show a pop-up): nothing is recorded.
      close: function () { close(false, false); },
      go: function (action) { if (tour) go(action); },
      isOpen: function () { return !!tour; },
      wasDismissed: function () { return dismissed; }
    };
  }

  var api = {
    visibleSteps: visibleSteps, shouldOpen: shouldOpen, transition: transition, counter: counter, nextLabel: nextLabel,
    localPath: localPath, withoutParam: withoutParam, spotRect: spotRect, focusRect: focusRect, placement: placement, scrollGoal: scrollGoal,
    shouldAutoStart: shouldAutoStart, unionRect: unionRect, frameRect: frameRect, frameScrollGoal: frameScrollGoal,
    start: start
  };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else {
    var started = start(document, window);
    if (started) window.showcaseTour = started;
  }
})();
