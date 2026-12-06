/* 접월당 무료 운세 가이드 — 공통 스크립트 (의존성 없음) */
(function () {
  "use strict";
  var d = document;

  /* 1) 카드 등장 */
  var items = d.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); }
      });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    for (var i = 0; i < items.length; i++) io.observe(items[i]);
  } else {
    for (var j = 0; j < items.length; j++) items[j].classList.add("is-in");
  }

  /* 2) 모바일 하단 고정 CTA — 본문 CTA가 화면에 들어오면 사라짐 */
  var bar = d.querySelector(".bar");
  var cta = d.querySelector(".cta");
  if (!bar) return;
  document.body.classList.add("has-bar");

  var ctaVisible = false, past = false;
  function sync() {
    var on = past && !ctaVisible;
    bar.classList.toggle("is-on", on);
    bar.setAttribute("aria-hidden", on ? "false" : "true");
    var links = bar.querySelectorAll("a");
    for (var k = 0; k < links.length; k++) {
      if (on) links[k].removeAttribute("tabindex");
      else links[k].setAttribute("tabindex", "-1");
    }
  }
  function onScroll() {
    past = (window.pageYOffset || d.documentElement.scrollTop) > 260;
    sync();
  }
  window.addEventListener("scroll", onScroll, { passive: true });

  if (cta && "IntersectionObserver" in window) {
    new IntersectionObserver(function (entries) {
      ctaVisible = entries[0].isIntersecting;
      sync();
    }, { threshold: 0.06 }).observe(cta);
  }
  onScroll();
})();
