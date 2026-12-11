(function () {
  var KEY = "keel-lang";
  var html = document.documentElement;
  var body = document.body;

  function apply(lang) {
    html.setAttribute("data-lang", lang);
    html.setAttribute("lang", lang === "zh" ? "zh-Hans" : "en");

    var title = body.getAttribute("data-title-" + lang);
    if (title) document.title = title;

    var desc = body.getAttribute("data-desc-" + lang);
    var meta = document.querySelector('meta[name="description"]');
    if (desc && meta) meta.setAttribute("content", desc);

    var ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle && title) ogTitle.setAttribute("content", title);
    var ogDesc = document.querySelector('meta[property="og:description"]');
    if (ogDesc && desc) ogDesc.setAttribute("content", desc);

    var buttons = document.querySelectorAll("[data-set-lang]");
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      b.setAttribute(
        "aria-pressed",
        b.getAttribute("data-set-lang") === lang ? "true" : "false"
      );
    }

    var labeled = document.querySelectorAll("[data-label-" + lang + "]");
    for (var j = 0; j < labeled.length; j++) {
      labeled[j].setAttribute(
        "aria-label",
        labeled[j].getAttribute("data-label-" + lang)
      );
    }

    var titled = document.querySelectorAll("[data-title-" + lang + "]");
    for (var k = 0; k < titled.length; k++) {
      titled[k].setAttribute("title", titled[k].getAttribute("data-title-" + lang));
    }

    try {
      localStorage.setItem(KEY, lang);
    } catch (e) {}
  }

  var buttons = document.querySelectorAll("[data-set-lang]");
  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener("click", function (event) {
      apply(event.currentTarget.getAttribute("data-set-lang"));
    });
  }

  var pending = document.querySelectorAll("[data-pending]");
  for (var p = 0; p < pending.length; p++) {
    pending[p].addEventListener("click", function (event) {
      event.preventDefault();
    });
  }

  apply(html.getAttribute("data-lang") || "en");
})();
