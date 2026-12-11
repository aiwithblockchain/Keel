(function () {
  var KEY = "keel-lang";
  var saved = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch (e) {}
  var nav =
    (navigator.languages && navigator.languages[0]) ||
    navigator.language ||
    "en";
  var lang = /^zh/i.test(saved || nav) ? "zh" : "en";
  document.documentElement.setAttribute("data-lang", lang);
  document.documentElement.setAttribute("lang", lang === "zh" ? "zh-Hans" : "en");
})();
