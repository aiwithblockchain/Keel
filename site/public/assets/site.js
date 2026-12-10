(function () {
  var KEY = "ow-lang";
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

  apply(html.getAttribute("data-lang") || "en");
})();
