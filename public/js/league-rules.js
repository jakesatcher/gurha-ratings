'use strict';
// League rules form: shows the points cap (roster size × points per player) as the admin types.
(function () {
  document.querySelectorAll('[data-cap-calc]').forEach(function (box) {
    var size = box.querySelector('[name="roster_size"]');
    var per = box.querySelector('[name="cap_per_player"]');
    var out = box.querySelector('[data-cap-result]');
    if (!size || !per || !out) return;
    function update() {
      var n = size.value.trim() === '' ? Number(size.placeholder) : Number(size.value);
      var p = per.value.trim() === '' ? null : Number(per.value);
      if (p === null) { out.textContent = out.getAttribute('data-auto') ? out.getAttribute('data-auto') + ' (automatic)' : 'No cap'; return; }
      if (!isFinite(n) || !isFinite(p) || n < 1 || p < 0) { out.textContent = '—'; return; }
      out.textContent = (Math.round(n * p * 100 + 1e-9) / 100).toFixed(2);
    }
    size.addEventListener('input', update);
    per.addEventListener('input', update);
    update();
  });
})();
