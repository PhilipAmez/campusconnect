/* PeerLoom liquid glass: tiny interaction layer.
   - every .lg-btn gets a pressed state that works on touch (the :active state
     is unreliable on iOS) and a small "bubble" burst on a confirmed tap
   - lgBurst(el) can be called after a successful action
   © PeerLoom Technologies Limited. */
(function () {
  if (window.__lgInit) return; window.__lgInit = true;
  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  function burst(el) {
    if (reduce || !el) return;
    for (var i = 0; i < 3; i++) {
      var b = document.createElement('span');
      var r = 6 + (i % 2) * 3;
      b.className = 'lg-bubble';
      b.style.cssText = 'width:' + r + 'px;height:' + r + 'px;left:' + (el.offsetWidth * (0.3 + i * 0.2) - r / 2) + 'px;top:' + (el.offsetHeight * 0.3) + 'px;--dx:' + ((i - 1) * 12) + 'px;animation-delay:' + (i * 90) + 'ms';
      el.appendChild(b);
      setTimeout(function (n) { return function () { n.remove(); }; }(b), 1300);
    }
  }
  window.lgBurst = burst;
  function down(e) { var b = e.target.closest && e.target.closest('.lg-btn,.ctrl-btn,.tool-btn'); if (b) b.classList.add('is-pressed'); }
  function up(e) { document.querySelectorAll('.is-pressed').forEach(function (n) { n.classList.remove('is-pressed'); }); }
  document.addEventListener('pointerdown', down, { passive: true });
  ['pointerup', 'pointercancel', 'pointerleave', 'dragend'].forEach(function (t) { document.addEventListener(t, up, { passive: true }); });
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.lg-btn-primary,.lg-btn-danger');
    if (b && !b.disabled) burst(b);
  });
})();