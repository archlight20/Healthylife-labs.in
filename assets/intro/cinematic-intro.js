/* =========================================================
   CinematicIntro: the opening sequence for HealthyLife labs.in
     1. the DNA animation fills the screen
     2. it travels to the upper right and settles there
     3. "HealthyLife labs.in" reveals letter by letter
     4. a 0–100% loader runs, tied to the site really being ready
     5. at 100% it waits: scroll, swipe up or press a key, and the intro lifts away like an unlocked phone screen
   Usage:
     CinematicIntro.play({
       ready: promise,            // resolves when the site is ready; the loader holds below 100% until then
       onPlaced: () => {},        // called once the DNA has settled: a good moment to draw the site under the backdrop
       onFull: () => {},          // called at 100%, while the intro still covers everything: put the site underneath
       onUnlockStart: () => {},   // called when the visitor starts to lift it (scroll, swipe, key or click)
       onProgress: v => {},       // 0 → 1 as it lifts (follows the finger while dragging), to settle the site in underneath
     }).then(() => { ...intro gone... });
     CinematicIntro.shouldPlay()  // true on a first visit or a reload, false when arriving from another page of the site
   Plain JavaScript, no dependencies. Moves only transform and opacity (plus a brief blur on the letters).
   ========================================================= */
(function () {
  'use strict';
  var DIR = (function () {   // files sit next to this script
    var s = document.currentScript && document.currentScript.src;
    return s ? s.slice(0, s.lastIndexOf('/') + 1) : 'assets/intro/';
  })();

  function shouldPlay() {
    var q = new URLSearchParams(location.search);
    if (q.get('intro') === '1') return true;
    if (q.get('intro') === '0') return false;
    var nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
    var type = nav ? nav.type : 'navigate';
    if (type === 'reload') return true;            // a full reload plays it again
    if (type === 'back_forward') return false;     // coming back inside the site does not
    try { if (document.referrer && new URL(document.referrer).origin === location.origin) return false; } catch (e) {}
    return true;
  }

  function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html) e.innerHTML = html; return e; }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function finished(a) { return a && a.finished ? a.finished.catch(function () {}) : Promise.resolve(); }
  function easeInOut(k) { return k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2; }

  // where the DNA comes to rest: the whole right side on wide screens (top to bottom, out to the edge,
  // starting just past the name), and the top of the screen, edge to edge, on tall ones
  function finalBox(title) {
    var vw = innerWidth, vh = innerHeight, tall = vw <= 720 || vw / vh < .9;
    if (tall) return { L: 0, T: 0, W: vw, H: Math.round(vh * .58) };
    var right = title ? title.getBoundingClientRect().right : vw * .55;
    var L = Math.round(Math.min(vw * .62, Math.max(vw * .5, right + 28)));
    return { L: L, T: 0, W: vw - L, H: vh };
  }
  // the transform that blows the resting box up to fill the screen
  function fillTransform(b) {
    var vw = innerWidth, vh = innerHeight, s = Math.max(vw / b.W, vh / b.H) * 1.01;
    return 'translate3d(' + (vw / 2 - (b.L + b.W / 2)).toFixed(1) + 'px,' + (vh / 2 - (b.T + b.H / 2)).toFixed(1) + 'px,0) scale(' + s.toFixed(4) + ')';
  }

  function play(opts) {
    opts = opts || {};
    var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    var small = innerWidth <= 720;
    var LOAD_MS = reduce ? 1200 : (opts.loadMs || 2600);
    var root = document.documentElement;

    /* ---------- build ---------- */
    var ci = el('div', 'ci');
    ci.setAttribute('role', 'dialog');
    ci.setAttribute('aria-modal', 'true');
    ci.setAttribute('aria-label', 'HealthyLife labs.in is loading');
    ci.tabIndex = -1;
    var bg = el('div', 'ci-bg');
    var dna = el('div', 'ci-dna');
    dna.setAttribute('aria-hidden', 'true');
    var drift = el('div', 'ci-drift');
    var poster = new Image(); poster.className = 'ci-poster'; poster.alt = ''; poster.decoding = 'async'; poster.fetchPriority = 'high';
    var anim = new Image(); anim.className = 'ci-anim'; anim.alt = ''; anim.decoding = 'async';
    drift.appendChild(poster); drift.appendChild(anim);
    var glow = el('div', 'ci-glow');
    var edge = el('div', 'ci-edge');
    dna.appendChild(glow); dna.appendChild(drift); dna.appendChild(edge);
    var brand = el('div', 'ci-brand');
    var title = el('h1', 'ci-title');
    title.setAttribute('aria-label', 'HealthyLife labs.in');
    var n = 0;
    [['HealthyLife', ''], ['labs.in', ' ci-g']].forEach(function (w) {
      var line = el('span', 'ci-line' + w[1]);
      line.setAttribute('aria-hidden', 'true');
      w[0].split('').forEach(function (c) { var s = el('span', 'ci-ch'); s.textContent = c; s.style.setProperty('--i', n++); line.appendChild(s); });
      if (w[1]) { var g = el('span', 'ci-glowtext'); g.textContent = w[0]; line.appendChild(g); }
      title.appendChild(line);
    });
    var load = el('div', 'ci-load',
      '<div class="ci-row"><span>Preparing your lab</span><span class="ci-pct">0%</span></div>' +
      '<div class="ci-bar" role="progressbar" aria-label="Loading" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>');
    brand.appendChild(title); brand.appendChild(load);
    var skip = el('button', 'ci-skip', 'Skip intro');
    skip.type = 'button';
    var lock = el('button', 'ci-lock',
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 6-6 6 6"/></svg>' +
      '<span>Scroll or swipe up to enter</span><i aria-hidden="true"></i>');
    lock.type = 'button'; lock.setAttribute('aria-label', 'Enter the site'); lock.tabIndex = -1;
    ci.appendChild(bg); ci.appendChild(dna); ci.appendChild(el('div', 'ci-tint')); ci.appendChild(brand); ci.appendChild(skip); ci.appendChild(lock);

    var label = load.querySelector('.ci-row span'), pct = load.querySelector('.ci-pct'), bar = load.querySelector('.ci-bar'), fill = bar.firstChild, glowText = title.querySelector('.ci-glowtext'), lastV = -1;

    /* ---------- place the DNA ---------- */
    var placed = false;
    function layout() {
      var b = finalBox(title);
      dna.classList.toggle('is-tall', b.T === 0 && b.L === 0);
      dna.style.left = b.L + 'px'; dna.style.top = b.T + 'px'; dna.style.width = b.W + 'px'; dna.style.height = b.H + 'px';
      if (!placed && !moving) dna.style.transform = fillTransform(b);
      return b;
    }
    var moving = false;
    layout();
    if (reduce) { placed = true; dna.style.transform = 'none'; edge.style.opacity = 1; ci.classList.add('is-placed'); }
    addEventListener('resize', layout);

    /* ---------- files: a still first frame at once, the animation as soon as it arrives ---------- */
    var shown = new Promise(function (res) {
      var settled = false, done = function () { if (!settled) { settled = true; res(); } };
      poster.onload = done;
      poster.onerror = function () { if (!anim.src) dna.classList.add('no-file'); done(); };
      poster.src = DIR + 'dna-poster.jpg';
      if (!reduce) {
        anim.onload = function () { dna.classList.add('has-anim'); dna.classList.remove('no-file'); done(); };
        anim.onerror = function () {
          if (anim.src.slice(-5) === '.webp') { anim.src = DIR + 'dna.gif'; return; }   // no WebP: the original GIF
          if (!poster.naturalWidth) dna.classList.add('no-file');
          done();
        };
        anim.src = DIR + 'dna.webp';
      }
      setTimeout(function () { if (!poster.naturalWidth && !anim.naturalWidth) dna.classList.add('no-file'); done(); }, 1500);
    });

    document.body.appendChild(ci);
    layout();   // now the name can be measured, so the DNA's resting place starts just past it
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (!placed && !moving) layout(); });
    root.style.overflow = 'hidden';
    var prevFocus = document.activeElement;

    /* ---------- the loader: eased 0–100, never past what is really ready ---------- */
    var isReady = false, hurry = false, prog = 0, lastAria = -1;
    Promise.resolve(opts.ready).then(function () { isReady = true; }, function () { isReady = true; });
    setTimeout(function () { isReady = true; }, opts.maxWait || 15000);   // never stuck on a slow network
    function runLoader() {
      return new Promise(function (resolve) {
        var t0 = performance.now(), last = t0;
        (function tick(now) {
          var dt = Math.min(64, now - last); last = now;
          var k = Math.min(1, (now - t0) / LOAD_MS), target = easeInOut(k);
          if (hurry) target = 1;
          if (!isReady) target = Math.min(target, .92);
          // follow the target closely; when the site lags, the count slows and waits rather than jumping
          prog += (target - prog) * (1 - Math.exp(-dt / (hurry ? 60 : 110)));
          if (isReady && (k >= 1 || hurry) && prog > .997) prog = 1;
          var v = Math.round(prog * 100);
          fill.style.transform = 'scaleX(' + prog.toFixed(4) + ')';
          if (v !== lastV) { lastV = v; pct.textContent = v + '%'; }
          glowText.style.opacity = (prog * .9).toFixed(3);
          if (v - lastAria >= 10 || v === 100) { lastAria = v; bar.setAttribute('aria-valuenow', v); }
          if (prog >= 1) resolve(); else requestAnimationFrame(tick);
        })(t0);
      });
    }

    /* ---------- the sequence ---------- */
    var skipNow = null;
    var skipped = new Promise(function (r) { skipNow = r; });
    var moveAnims = [];
    function doSkip() { hurry = true; moveAnims.forEach(function (a) { try { a.finish(); } catch (e) {} }); skipNow(); }
    skip.addEventListener('click', doSkip);
    function onKey(e) { if (e.key === 'Escape') doSkip(); }
    addEventListener('keydown', onKey);
    setTimeout(function () { ci.classList.add('is-skippable'); }, 1200);
    function orSkip(p) { return Promise.race([p, skipped]); }

    function move() {
      if (placed) return Promise.resolve();
      moving = true;
      var b = layout(), from = fillTransform(b), dur = 1500;
      var easing = 'cubic-bezier(.65, 0, .2, 1)';
      var a = dna.animate([{ transform: from }, { transform: 'none' }], { duration: hurry ? 1 : dur, easing: easing, fill: 'forwards' });
      moveAnims.push(a, edge.animate([{ opacity: 0 }, { opacity: 1 }], { duration: hurry ? 1 : dur, easing: easing, fill: 'forwards' }));
      // a moment of soft focus while it travels
      if (!small && !hurry) moveAnims.push(drift.animate([{ filter: 'blur(0px) brightness(1)' }, { filter: 'blur(2.5px) brightness(.88)', offset: .45 }, { filter: 'blur(0px) brightness(1)' }], { duration: dur, easing: 'ease-in-out' }));
      ci.classList.add('is-placed');
      return finished(a).then(function () {
        placed = true; moving = false; dna.style.transform = 'none'; a.cancel(); edge.style.opacity = 1;
        if (opts.onPlaced) try { opts.onPlaced(); } catch (e) {}
      });
    }

    /* ---------- 5. the unlock: the intro lifts like a phone lock screen ---------- */
    function call(name, v) { if (opts[name]) try { opts[name](v); } catch (e) {} }
    function unlock() {
      removeEventListener('keydown', onKey);
      return new Promise(function (resolve) {
        var p = 0, tw = 0, going = false, started = false, drag = null, H = innerHeight, peek = 0;
        function begin() { if (!started) { started = true; clearTimeout(peek); call('onUnlockStart'); } }
        function apply(v) {
          p = v;
          ci.style.transform = v ? 'translate3d(0,' + (-v * 100).toFixed(3) + '%,0)' : '';
          var r = (Math.min(1, v * 5) * 44).toFixed(1) + 'px';
          ci.style.borderRadius = v ? '0 0 ' + r + ' ' + r : '';
          call('onProgress', v);
        }
        function tween(to, dur, cb) {
          cancelAnimationFrame(tw);
          var from = p, t0 = performance.now();
          (function f(now) {
            var k = Math.min(1, ((now || performance.now()) - t0) / dur), e = 1 - Math.pow(1 - k, 3);   // fast start, soft landing
            apply(from + (to - from) * e);
            if (k < 1) tw = requestAnimationFrame(f); else { tw = 0; if (cb) cb(); }
          })(t0);
        }
        function go() {
          if (going) return;
          going = true; drag = null; begin();
          if (reduce) {   // no sliding: a short fade instead
            call('onProgress', 1);
            finished(ci.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 350, fill: 'forwards' })).then(done);
            return;
          }
          tween(1, 520 + 430 * (1 - p), done);
        }
        function done() {
          removeEventListener('wheel', onWheel, { passive: false });
          removeEventListener('keydown', onKeyUp);
          removeEventListener('pointermove', onMove);
          removeEventListener('pointerup', onUp);
          removeEventListener('pointercancel', onUp);
          resolve();
        }
        function onWheel(e) { e.preventDefault(); if (e.deltaY > 2) go(); }
        function onKeyUp(e) {
          if (['ArrowDown', 'PageDown', ' ', 'Spacebar', 'Enter', 'Escape', 'End'].indexOf(e.key) > -1) { e.preventDefault(); go(); }
        }
        function onMove(e) {
          if (!drag || e.pointerId !== drag.id || going) return;
          var dy = drag.y - e.clientY;
          if (!drag.cap && Math.abs(dy) > 8) { drag.cap = true; begin(); cancelAnimationFrame(tw); try { ci.setPointerCapture(e.pointerId); } catch (er) {} }
          if (drag.cap) apply(Math.max(0, dy) / H);   // the screen follows the finger
        }
        function onUp(e) {
          if (!drag || e.pointerId !== drag.id || going) return;
          var v = (drag.y - e.clientY) / Math.max(1, performance.now() - drag.t), moved = drag.cap;
          drag = null;
          if (!moved) return;
          if (p > .14 || v > .45) go(); else tween(0, 320);   // a short flick is enough; a small drag springs back
        }
        ci.addEventListener('pointerdown', function (e) {
          if (going || e.target.closest('.ci-skip')) return;   // a swipe may start anywhere, the prompt included (it sits where a thumb swipes)
          H = innerHeight;
          drag = { y: e.clientY, t: performance.now(), id: e.pointerId, cap: false };
        });
        lock.addEventListener('click', go);
        addEventListener('wheel', onWheel, { passive: false });
        addEventListener('keydown', onKeyUp);
        addEventListener('pointermove', onMove, { passive: true });
        addEventListener('pointerup', onUp);
        addEventListener('pointercancel', onUp);

        call('onProgress', 0);
        label.textContent = 'Ready';
        ci.classList.add('is-ready');
        lock.tabIndex = 0;   // reachable with Tab; Enter, Space or the arrow keys already unlock from anywhere
        if (hurry) { go(); return; }   // "Skip intro" goes straight through
        // if nothing happens for a moment, the screen lifts a little and drops back, to show it can be pushed up
        if (!reduce) peek = setTimeout(function () {
          if (started || going) return;
          tween(.05, 420, function () { if (!started && !going) tween(0, 620); });
        }, 2600);
      });
    }

    function cleanup() {
      removeEventListener('resize', layout);
      if (ci.parentNode) ci.parentNode.removeChild(ci);
      root.style.overflow = '';
      if (prevFocus && prevFocus.focus && prevFocus !== document.body) try { prevFocus.focus(); } catch (e) {}
    }

    return shown.then(function () {
      ci.focus({ preventScroll: true });   // focus moves into the intro, without lighting up a focus ring
      if (reduce) {
        if (opts.onPlaced) try { opts.onPlaced(); } catch (e) {}
        ci.classList.add('is-brand', 'is-loading');
        return runLoader();
      }
      // 1. fullscreen DNA for a moment, then 2. it travels to the upper right
      return orSkip(wait(1700)).then(function () {
        var travel = move();
        // 3. the name starts to arrive while the DNA is still settling
        return orSkip(wait(hurry ? 0 : 750)).then(function () {
          ci.classList.add('is-brand');
          return orSkip(wait(hurry ? 0 : 450));
        }).then(function () {
          // 4. the loader
          ci.classList.add('is-loading');
          return Promise.all([runLoader(), travel]);
        });
      });
    }).then(function () {
      call('onFull');
      return wait(hurry ? 60 : 250);   // a breath at 100%
    }).then(unlock).then(cleanup, function (e) { cleanup(); throw e; });
  }

  window.CinematicIntro = { play: play, shouldPlay: shouldPlay };
})();
