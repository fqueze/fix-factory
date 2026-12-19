// What you do on the page (src/view/html/page.ts renders it): what you open, command forms without page reloads,
// copy-to-clipboard, moz-phab runs, presence; and the server's events, passed on to page.ts. Served as is.
(function () {
  "use strict";

  // The commands you sent that the orchestrator hasn't run yet: their buttons say "Sent" until it has (it can take a
  // few seconds, and a refresh in between would give the button back). Forms with text you type stay usable.
  var pendingCommands = [];
  var pendingSeq = 0;
  function refreshPending() {
    var s = ++pendingSeq;
    return fetch("/api/pending", { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.ok ? r.json() : [];
      })
      .then(function (list) {
        if (s !== pendingSeq) return;
        pendingCommands = list;
        markSent();
      }, function () {});
  }
  function isPending(c) {
    return pendingCommands.some(function (p) {
      return Object.keys(c).every(function (k) {
        return JSON.stringify(p[k]) === JSON.stringify(c[k]);
      });
    });
  }
  function markSent() {
    document.querySelectorAll("form.cmd").forEach(function (form) {
      if (form.querySelector("input[type=text], textarea:not([hidden])")) return;
      var button = form.querySelector("button");
      if (!button || button.dataset.copy) return;
      var inputs = form.querySelectorAll("input[name=command]");
      var sent = inputs.length > 0 && Array.prototype.every.call(inputs, function (i) {
        try {
          return isPending(JSON.parse(i.value));
        } catch (e) {
          return false;
        }
      });
      if (sent && button.dataset.sent === undefined) {
        button.dataset.sent = button.textContent;
        button.style.minWidth = button.offsetWidth + "px";
        button.textContent = "Sent";
        button.disabled = true;
      } else if (sent && button.textContent !== "Sent") {
        // Rendered again since, with its label.
        button.textContent = "Sent";
      } else if (!sent && button.dataset.sent !== undefined) {
        button.textContent = button.dataset.sent;
        delete button.dataset.sent;
        button.style.minWidth = "";
        button.disabled = false;
      }
    });
  }

  function requestElement(id) {
    return document.querySelector('[data-request="' + CSS.escape(id) + '"]');
  }

  // A stack's Send button of its test plans says how many are checked.
  function countTestPlans(root) {
    root.querySelectorAll("form.tp-foot").forEach(function (form) {
      var n = document.querySelectorAll('input[type=checkbox][form="' + CSS.escape(form.id) + '"]:checked').length;
      var button = form.querySelector("[data-tp-send]");
      button.textContent = "Send " + n + " test plan" + (n === 1 ? "" : "s");
      button.disabled = n === 0;
    });
  }
  document.addEventListener("change", function (event) {
    if (event.target.matches && event.target.matches("input[type=checkbox][form]")) countTestPlans(document);
  });
  // A click on a test plan (not on its links and controls, nor a selection of its text) checks or unchecks it.
  document.addEventListener("click", function (event) {
    var t = event.target;
    var entry = t.closest && t.closest(".tp-entry");
    if (!entry || t.closest("a, button, input, textarea, label, summary, form, details.job")) return;
    if (!window.getSelection().isCollapsed) return;
    var box = entry.querySelector(".tp-check input");
    if (!box || box.disabled) return;
    box.checked = !box.checked;
    countTestPlans(document);
  });
  // A part the page rendered from its model (src/view/html/page.ts): what this script sets on it again.
  document.addEventListener("factory:morphed", function (event) {
    countTestPlans(event.target);
    markSent();
    closeSentTestPlans(event.target);
  });
  // The test plans' panel closes with its Close button, a click beside it, or Escape (not while a moz-phab run's
  // panel is over it).
  document.addEventListener("click", function (event) {
    var t = event.target;
    if (!t.closest) return;
    var panel = (t.classList.contains("tp-backdrop") || t.closest(".tp-close")) && t.closest("details.tp-panel");
    if (panel) panel.open = false;
  });
  // Once its test plans you sent are set, with none left to send, it closes, as a moz-phab run's panel does once done.
  function closeSentTestPlans(root) {
    root.querySelectorAll("details.tp-panel[open]").forEach(function (d) {
      var key = "tp-sent " + keyOf(d);
      if (!sessionStorage.getItem(key) || !d.querySelector(".tp-list") || d.querySelector(".tp-setting, .tp-check input:not(:disabled)")) return;
      sessionStorage.removeItem(key);
      d.open = false;
    });
  }
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape" || mozPhab) return;
    document.querySelectorAll("details.tp-panel[open]").forEach(function (d) {
      d.open = false;
    });
  });

  // The header's height, which wraps on narrow windows, for the room scrolling to a link leaves above it.
  var header = document.querySelector("header");
  function headerHeight() {
    document.documentElement.style.setProperty("--header-height", header.offsetHeight + "px");
  }
  headerHeight();
  new ResizeObserver(headerHeight).observe(header);
  // A link to a part of the page (the agents list's, a ⚑'s) opens it and the folds it's in, its request first, then
  // scrolls to it: inside a closed one, it would land wherever that fold is. Its dropdown closes.
  function goTo(target) {
    for (var d = target.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
    // A patch's line is laid out by its parts (display: contents), so has no box to scroll to: its first part has.
    while (getComputedStyle(target).display === "contents" && target.firstElementChild) target = target.firstElementChild;
    target.scrollIntoView();
  }
  // For src/view/html/page.ts: a link to another request on the page goes there once its body is rendered.
  window.factoryGoTo = goTo;
  document.addEventListener("click", function (event) {
    var a = event.target.closest && event.target.closest('a[href^="#"]');
    var id = a && a.hash.length > 1 && decodeURIComponent(a.hash.slice(1));
    // An item's row is a patch row (fix-<item>) once it has patches: a link to item-<item> goes there.
    var target = id && (document.getElementById(id) || (id.startsWith("item-") && document.querySelector('[data-item="' + CSS.escape(id.slice(5)) + '"]')));
    if (!target) return;
    event.preventDefault();
    a.blur();
    goTo(target);
  });
  // What you opened (requests, and folded parts of them: rows, closed groups, an agent's activity) stays
  // open when a request is re-rendered, and in the URL's hash, so a reload (after the server restarted on
  // new code) opens it again.
  var opened = new Set(
    location.hash
      .slice(1)
      .split(",")
      .filter(Boolean)
      .map(decodeURIComponent)
  );
  function keyOf(d) {
    if (d.matches("details.req")) return "r " + d.dataset.request;
    var req = d.dataset.fold && d.closest("[data-request]");
    return req ? req.dataset.request + " " + d.dataset.fold : null;
  }
  // Inside a closed request nothing counts as open, and a part that's gone (a group row replaced by its
  // patch's) is forgotten (not while its body is on its way): after each render, each request's folds looked up once.
  function pruneOpened() {
    var folds = new Map(); // by request, those on the page
    opened.forEach(function (key) {
      var sp = key.indexOf(" ");
      var request = key.slice(0, sp);
      if (request === "r") return;
      if (!opened.has("r " + request)) {
        opened.delete(key);
        return;
      }
      if (!folds.has(request)) {
        var el = requestElement(request);
        folds.set(request, el && !el.querySelector(":scope > .rbody[data-lazy]") && new Set(Array.prototype.map.call(el.querySelectorAll("details[data-fold], .sec[data-fold], .clip[data-fold]"), function (d) {
          return d.dataset.fold;
        })));
      }
      var present = folds.get(request);
      if (present && !present.has(key.slice(sp + 1))) opened.delete(key);
    });
  }
  function saveOpened() {
    var text = Array.from(opened).map(encodeURIComponent).join(",");
    var hash = text ? "#" + text : "";
    // Only on a change: re-rendered parts call this on every update, and browsers throttle history calls.
    if (hash !== location.hash) history.replaceState(null, "", location.pathname + location.search + hash);
  }
  // For src/view/html/page.ts: whether a request (no fold) or a fold of it is open, to render its contents.
  window.factoryOpened = function (request, fold) {
    return opened.has(fold === undefined ? "r " + request : request + " " + fold);
  };
  window.factoryOpenedIn = function (request) {
    return Array.from(opened).filter(function (key) {
      return key.startsWith(request + " ");
    });
  };
  // A request's own page has it open.
  var ownRequest = /^\/requests\/([^/]+)$/.exec(location.pathname);
  if (ownRequest) opened.add("r " + decodeURIComponent(ownRequest[1]));
  // A bug's label you're filing stays a field to paste its number in, in what the page rendered since.
  document.addEventListener("factory:morphed", function () {
    pruneOpened();
    saveOpened();
    pasteFields(false);
  });
  // A fix of several patches: its line, under its patches', opens with one of them and closes with the last.
  document.addEventListener("click", function (event) {
    var t = event.target;
    if (!t.closest || t.closest("a, button, input, textarea, select, label, details.menu")) return;
    var patch = t.closest(".fixrow > details.row[data-patch]");
    if (!patch || !t.closest(".fixrow > details.row > summary")) return;
    var fix = patch.parentElement.querySelector(":scope > details.row[data-fix]");
    var others = patch.parentElement.querySelectorAll(":scope > details.row[data-patch][open]");
    if (!patch.open) fix.open = true;
    else if (others.length === 1) fix.open = false;
  });
  document.addEventListener(
    "toggle",
    function (event) {
      var d = event.target;
      var key = d.matches && keyOf(d);
      if (!key || d.open === opened.has(key)) return;
      if (d.open) opened.add(key);
      else opened.delete(key);
      saveOpened();
      // page.ts renders what it opened, or no more.
      var sp = key.indexOf(" ");
      document.dispatchEvent(new CustomEvent("factory:opened", { detail: key.startsWith("r ") ? { request: key.slice(2) } : { request: key.slice(0, sp), fold: key.slice(sp + 1) } }));
    },
    true
  );
  // A request's line can be selected, its name to copy: a drag over it or a triple-click doesn't fold or unfold it (a
  // double-click's second click undoes its first).
  document.addEventListener("click", function (event) {
    var t = event.target;
    var summary = t.closest && t.closest("summary");
    if (!summary || !summary.matches("details.req > summary") || t.closest("a, button, input, textarea, select, label")) return;
    if (event.detail > 2 || (event.detail === 1 && !window.getSelection().isCollapsed)) event.preventDefault();
  });
  // Clicks in a ⚑ area that aren't on a control mustn't fold the request.
  document.addEventListener("click", function (event) {
    var t = event.target;
    if (!t.closest) return;
    if (t.closest("summary .action") && !t.closest("button, a, input, textarea, select, label")) {
      event.preventDefault();
    }
    // The left margin of an open row's body folds it, as its icon does.
    if (t.matches("details.row[open] > :is(.under, .rowbody)") && event.offsetX < parseFloat(getComputedStyle(t).paddingLeft)) {
      t.parentElement.open = false;
    }
    var clamped = t.closest("[data-expand]");
    if (clamped && !t.closest("a")) clamped.classList.toggle("open");
    // Push to try… opens its box under its line, focused; again, closes it.
    var ask = t.closest("[data-ask-push]");
    if (ask) {
      // With one stack, on the Try pushes heading, which it unfolds; with several, under each.
      var section = ask.closest(".sec");
      if (section && section.classList.contains("folded")) {
        section.classList.remove("folded");
        opened.delete(keyOf(section));
        saveOpened();
      }
      var box = section ? section.querySelector("form.ask-push") : ask.closest(".stack-submit").nextElementSibling;
      box.hidden = !box.hidden;
      if (!box.hidden) box.querySelector("textarea").focus();
    }
    // Revise… opens its push's row at the box.
    var revise = t.closest("[data-revise]");
    if (revise) {
      var row = revise.closest("details.row");
      row.open = true;
      row.querySelector("form.revise textarea").focus();
    }
  });

  // A bug to file you opened in Bugzilla: back here, its label is a field to paste its number in, focused, so filing
  // it is paste and Enter. Escape gives the label back.
  var filing = new Set(); // request + "\n" + patch
  document.addEventListener("click", function (event) {
    var a = event.target.closest && event.target.closest("a.bug.tofile[data-patch]");
    var req = a && a.closest("[data-request]");
    if (!req) return;
    filing.add(req.dataset.request + "\n" + a.dataset.patch);
    setTimeout(pasteFields, 0, false);
  });
  // Coming back to this tab from Bugzilla's.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") pasteFields(true);
  });
  function pasteFields(focus) {
    if (!filing.size) return;
    filing.forEach(function (key) {
      var parts = key.split("\n");
      document.querySelectorAll('a.bug.tofile[data-patch="' + CSS.escape(parts[1]) + '"]').forEach(function (a) {
        var form = document.createElement("form");
        form.className = "cmd bugpaste";
        form.method = "post";
        form.action = "/api/commands";
        form.dataset.key = key;
        form.innerHTML = '<input type="hidden" name="command"><input type="text" name="bugOrText" required placeholder="Bug number" title="Enter sends it; Escape gives the Bug to file link back">';
        form.elements.command.value = JSON.stringify({ cmd: "set-bug", request: parts[0], patch: parts[1] });
        form.addEventListener("keydown", function (event) {
          if (event.key !== "Escape") return;
          filing.delete(key);
          form.replaceWith(a);
        });
        a.replaceWith(form);
      });
    });
    var field = focus && document.querySelector("form.bugpaste input[type=text]");
    if (field) field.focus();
  }

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form.classList.contains("cmd")) return;
    event.preventDefault();
    // A copy button's form says nothing more: the button says "Copied".
    var button = event.submitter || form.querySelector("button");
    if (button && button.dataset.copy) button = null;
    if (button) button.disabled = true;
    if (form.classList.contains("tp-foot")) sessionStorage.setItem("tp-sent " + keyOf(form.closest("details.tp-panel")), "1");
    // Sent until it gets through (send.js): the button stays disabled meanwhile.
    ffSend(new URLSearchParams(new FormData(form)))
      .then(function () {
        if (form.dataset.key) filing.delete(form.dataset.key);
        form.querySelectorAll("input[type=text], textarea:not([hidden])").forEach(function (i) {
          i.value = "";
        });
        // A ⚑ you dismissed goes away now, not at the next refresh.
        var dismissed = /"cmd":"dismiss"/.test((form.querySelector("input[name=command]") || {}).value || "");
        var flag = dismissed && form.closest("[data-key]");
        if (flag) flag.remove();
        else if (button && form.querySelector("input[type=text], textarea:not([hidden])")) say(button, "Sent", 3000);
        else if (button) refreshPending();
      })
      .catch(function (e) {
        if (button) button.disabled = false;
        flash(form, e.message, "error");
      });
  });

  // The button says what happened ("Sent", "Copied"), disabled and keeping its width, until the page re-renders
  // it or a few seconds pass.
  function say(button, text, ms) {
    if (button.dataset.label === undefined) button.dataset.label = button.textContent;
    button.style.minWidth = button.offsetWidth + "px";
    button.textContent = text;
    button.disabled = true;
    clearTimeout(button.sayTimer);
    button.sayTimer = setTimeout(function () {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
      button.style.minWidth = "";
      button.disabled = false;
    }, ms);
  }

  function flash(form, text, cls) {
    var span = document.createElement("span");
    span.className = cls;
    span.textContent = text;
    form.appendChild(span);
    setTimeout(function () {
      span.remove();
    }, cls === "error" ? 6000 : 1500);
  }

  // A one-line looking box grows to its text, up to its max-height (scrolling beyond).
  document.addEventListener("input", function (event) {
    var area = event.target;
    if (!area.matches || !area.matches("textarea.oneline")) return;
    area.style.height = "";
    area.style.height = area.offsetHeight - area.clientHeight + area.scrollHeight + "px";
  });

  // In a box whose button touches it, or one that looks like a one-line box (pasted text keeps its lines), Enter sends;
  // Shift+Enter makes a new line.
  document.addEventListener("keydown", function (event) {
    var area = event.target.closest && event.target.closest("form.joined textarea, textarea.oneline");
    if (!area || event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (area.value.trim()) area.form.requestSubmit();
  });

  // The landed list, and the finished requests, ease a row's lines open or closed only as the pointer enters or leaves
  // them.
  function easeLanded(event) {
    var list = event.target.closest && event.target.closest(".compact-rows, #section-finished");
    if (!list || list.contains(event.relatedTarget)) return;
    list.classList.add("easing");
    clearTimeout(list.easingTimer);
    list.easingTimer = setTimeout(function () {
      list.classList.remove("easing");
    }, 200);
  }
  document.addEventListener("mouseover", easeLanded);
  document.addEventListener("mouseout", easeLanded);

  // A section's heading (Landed, Try pushes…) folds it, the landed rows past the first five folded again with it.
  // Not its buttons.
  document.addEventListener("click", function (event) {
    var head = event.target.closest && event.target.closest(".sec > h3.sec-head");
    if (!head || event.target.closest("button, a, form, input, textarea, summary, .tp-backdrop")) return;
    var section = head.parentElement;
    var key = keyOf(section);
    var folded = section.classList.toggle("folded");
    if (folded) {
      var rest = section.querySelector("details.rest");
      if (rest) rest.open = false;
      opened.add(key);
    } else opened.delete(key);
    saveOpened();
  });

  // A long diff's button shows it all, or its start again (scrolled back to its top when that's out of view).
  document.addEventListener("click", function (event) {
    var button = event.target.closest && event.target.closest(".clip > .clip-toggle");
    if (!button) return;
    var clip = button.parentElement;
    var key = keyOf(clip);
    if (clip.classList.toggle("shown")) opened.add(key);
    else {
      opened.delete(key);
      if (clip.getBoundingClientRect().top < 0) clip.scrollIntoView({ block: "start" });
    }
    saveOpened();
  });

  // An open ⋯ menu closes on a click anywhere else. In a request's summary line, opening it mustn't fold the request.
  document.addEventListener("click", function (event) {
    var own = event.target.closest && event.target.closest("details.menu > summary");
    if (own) {
      event.preventDefault();
      own.parentElement.open = !own.parentElement.open;
    }
    if (event.target.closest && event.target.closest("details.menu > .menu-items") && !event.target.closest("button, a, input")) {
      event.preventDefault();
    }
    document.querySelectorAll("details.menu[open]").forEach(function (menu) {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });

  document.addEventListener("click", function (event) {
    // A ⚑'s ⧉: its text is on the button.
    var copier = event.target.closest && event.target.closest("[data-copy-text]");
    if (copier) {
      event.preventDefault();
      // An icon is marked, not relabelled: its box doesn't shift.
      copyText(copier.dataset.copyText).then(function () {
        if (!copier.classList.contains("icon")) return say(copier, "Copied", 1500);
        copier.classList.add("copied");
        setTimeout(function () {
          copier.classList.remove("copied");
        }, 1500);
      });
      return;
    }
    var button = event.target.closest && event.target.closest("[data-copy]");
    if (!button) return;
    // Copy buttons inside a request's summary line mustn't fold it.
    event.preventDefault();
    var area = document.getElementById(button.dataset.copy);
    if (!area) return;
    // A moz-phab command's ⧉ tells the factory you copied it, as running it does.
    if (button.dataset.copyMozphab) ffSend(copiedCommand(JSON.parse(button.dataset.copyMozphab)));
    var done = function () {
      // An icon is marked, not relabelled: its box doesn't shift.
      if (!button.classList.contains("icon")) return say(button, "Copied", 1500);
      button.classList.add("copied");
      setTimeout(function () {
        button.classList.remove("copied");
      }, 1500);
    };
    // What the page was rendered with, whatever a form restore put in it since.
    if (area.hidden) area.value = area.defaultValue;
    // Said before it (a reply the factory drafted says so): copied through copyText, the text box left as it is.
    if (button.dataset.copyPrefix) {
      copyText(button.dataset.copyPrefix + area.value).then(done);
    } else if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(area.value).then(done);
    } else {
      // The page is often opened over plain http from another machine, where the
      // clipboard API isn't available.
      // A hidden textarea can't be selected.
      var hidden = area.hidden;
      area.hidden = false;
      area.select();
      document.execCommand("copy");
      area.hidden = hidden;
      done();
    }
  });

  // The clipboard API, or, over plain http from another machine where it isn't available, a textarea's selection.
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    var area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
    return Promise.resolve();
  }

  // Tells the orchestrator you're here: it polls Phabricator only while you are
  // (docs/ORCHESTRATOR.md). Not a user action, so no feedback, and failures are
  // ignored: the next one comes at the next visibility change or tick.
  var PRESENCE_MS = 15 * 60 * 1000;
  var presenceTimer = null;
  var lastVisibleSent = -Infinity;
  function sendPresence() {
    var visible = document.visibilityState === "visible";
    // Flipping between tabs shouldn't append a command each time.
    if (visible && Date.now() - lastVisibleSent < 60 * 1000) return;
    if (visible) lastVisibleSent = Date.now();
    fetch("/api/commands", {
      method: "POST",
      // Lets the "hidden" one go out when the tab is closing.
      keepalive: true,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: "presence", visible: visible }),
    }).catch(function () {});
  }
  function onVisibilityChange() {
    clearInterval(presenceTimer);
    presenceTimer = null;
    sendPresence();
    if (document.visibilityState === "visible") presenceTimer = setInterval(sendPresence, PRESENCE_MS);
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  if (document.visibilityState === "visible") onVisibilityChange();

  // Same output as formatDuration in pages/common.ts.
  function formatDuration(ms) {
    var s = Math.round(ms / 1000);
    if (s < 60) return s + " s";
    var min = Math.round(s / 60);
    if (min < 60) return min + " min";
    var h = ms / 3600000;
    return h < 10 ? h.toFixed(1).replace(/\.0$/, "") + " h" : Math.round(h) + " h";
  }
  setInterval(function () {
    document.querySelectorAll("[data-since]").forEach(function (el) {
      el.textContent = formatDuration(Date.now() - Date.parse(el.getAttribute("data-since")));
    });
  }, 5000);
  // After the server restarted on new code, the page reloads, once nothing you typed would be lost.
  // The server renders its id on the page, so a page from an earlier run reloads on its first hello.
  var bootId = document.body.dataset.boot;
  function typing() {
    // Drafted replies come filled in: only a focused field, or one you changed, counts, and only with text.
    return Array.prototype.some.call(document.querySelectorAll("input[type=text], textarea:not([hidden])"), function (i) {
      return i.value !== "" && (i === document.activeElement || i.value !== i.defaultValue);
    });
  }
  var reloading = false;
  function reloadWhenIdle() {
    reloading = true;
    if (typing() || ffSend.pending()) setTimeout(reloadWhenIdle, 5000);
    else location.reload();
  }
  // A connection that went dead without an error (a machine that slept) gets no more events: one silent for
  // longer than a few heartbeats (30 s) is replaced, and its open handler catches up on what was missed.
  var connectedOnce = false;
  var source = null;
  var lastSeen = Date.now();
  function seen() {
    lastSeen = Date.now();
  }
  setInterval(function () {
    if (Date.now() - lastSeen < 75000) return;
    seen();
    source.close();
    connect();
  }, 10000);
  function connect() {
    source = new EventSource("/events");
    ["open", "hello", "changed", "model", "ping"].forEach(function (type) {
      source.addEventListener(type, seen);
    });
    source.addEventListener("hello", function (event) {
      if (JSON.parse(event.data) !== bootId && !reloading) reloadWhenIdle();
    });
    source.addEventListener("open", function () {
      // After a server restart or a network drop, changes may have been missed.
      if (connectedOnce) document.dispatchEvent(new CustomEvent("factory:resync"));
      connectedOnce = true;
    });
    // A request's model changed: the parts it renders update (src/view/html/page.ts).
    source.addEventListener("model", function (event) {
      document.dispatchEvent(new CustomEvent("factory:model", { detail: JSON.parse(event.data) }));
    });
    source.addEventListener("changed", function (event) {
      var request = JSON.parse(event.data);
      // A request's own page shows nothing of the others.
      if (ownRequest && request !== decodeURIComponent(ownRequest[1])) return;
      document.dispatchEvent(new CustomEvent("factory:changed", { detail: request }));
      // What it put on the page may hold buttons you clicked that haven't run yet.
      refreshPending();
    });
  }
  function postJson(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().then(function (b) {
        if (!r.ok) throw new Error(b.error || r.statusText);
        return b;
      });
    });
  }

  // What copying a moz-phab command tells the factory: a reorg's answers its land ⚑.
  function copiedCommand(run) {
    return run.key !== undefined ? { cmd: "copied-reorg", request: run.request, key: run.key } : { cmd: "copied-submit", request: run.request, stack: run.stack, ...(run.single ? { single: run.single } : {}), ...(run.upTo ? { upTo: run.upTo } : {}) };
  }

  // A moz-phab button runs its command on the factory's machine (mozphab-runs.ts), in a panel at the center of the
  // window showing its output as it comes, in its colors. Its question (YES/No/Always) becomes YES and Cancel:
  // Enter says yes, Escape is ctrl-c (or closes the panel once it ended).
  var mozPhab = null; // { panel, term, output, source, id, exit }
  var PROMPT = /\((YES\/No[^)]*)\)\?\s*$/;

  document.addEventListener("click", function (event) {
    var button = event.target.closest && event.target.closest("[data-mozphab]");
    if (!button || button.disabled) return;
    event.preventDefault();
    if (mozPhab) return;
    var run = JSON.parse(button.dataset.mozphab);
    openMozPhab(button.textContent);
    postJson("/api/mozphab", run).then(
      function (b) {
        if (!mozPhab) return;
        mozPhab.id = b.id;
        mozPhab.panel.querySelector(".mp-cmd").value = b.command;
        watchMozPhab(mozPhab, 0);
      },
      function (e) {
        mozPhab.output = e.message;
        mozPhab.exit = "not started";
        renderMozPhab();
      },
    );
  });

  // Its output from the start, each time it connects: the server restarting (the run goes on) starts it again.
  function watchMozPhab(m, tries) {
    var fresh = true;
    var source = (m.source = new EventSource("/api/mozphab/" + encodeURIComponent(m.id) + "/events"));
    source.onmessage = function (msg) {
      if (mozPhab !== m) return source.close();
      var e = JSON.parse(msg.data);
      tries = 0;
      if (e.out !== undefined) {
        m.output = fresh ? e.out : m.output + e.out;
        fresh = false;
      } else {
        source.close();
        m.exit = e.exit;
      }
      renderMozPhab();
    };
    source.onerror = function () {
      source.close();
      if (mozPhab !== m || m.exit !== undefined) return;
      // A minute of trying: a restart takes seconds; a run the server doesn't know is gone.
      if (tries >= 30) {
        m.exit = "lost";
        return renderMozPhab();
      }
      setTimeout(function () {
        if (mozPhab === m) watchMozPhab(m, tries + 1);
      }, 2000);
    };
  }

  function openMozPhab(label) {
    var panel = document.createElement("div");
    panel.className = "mp-backdrop";
    panel.innerHTML =
      '<div class="mp-panel" role="dialog" aria-modal="true"><div class="mp-head"><b></b><input class="mp-cmd" readonly aria-label="The command"><button type="button" class="btn icon mp-copy" title="Copy the command" aria-label="Copy the command">⧉</button></div><pre class="mp-term"></pre><div class="mp-foot"><span class="mp-status"></span>' +
      '<button type="button" class="btn primary mp-yes" title="Enter">YES</button><button type="button" class="btn mp-stop" title="Stops it, as ctrl-c does (Escape)">Cancel</button><button type="button" class="btn mp-close" title="Escape">Close</button></div></div>';
    panel.querySelector(".mp-head b").textContent = label;
    document.body.appendChild(panel);
    mozPhab = { panel: panel, term: panel.querySelector(".mp-term"), output: "", source: null, id: null, exit: undefined, answered: 0 };
    panel.querySelector(".mp-yes").addEventListener("click", function () {
      mozPhabInput("yes");
    });
    panel.querySelector(".mp-stop").addEventListener("click", function () {
      mozPhabInput("interrupt");
    });
    panel.querySelector(".mp-close").addEventListener("click", closeMozPhab);
    var copy = panel.querySelector(".mp-copy");
    copy.addEventListener("click", function () {
      copyText(panel.querySelector(".mp-cmd").value).then(function () {
        copy.classList.add("copied");
        setTimeout(function () {
          copy.classList.remove("copied");
        }, 1500);
      });
    });
    renderMozPhab();
  }

  function mozPhabInput(key) {
    if (!mozPhab || !mozPhab.id || mozPhab.exit !== undefined) return;
    // Answered: YES goes until moz-phab asks again, after what it said so far.
    mozPhab.answered = mozPhab.output.length;
    renderMozPhab();
    postJson("/api/mozphab/" + encodeURIComponent(mozPhab.id) + "/input", { key: key }).catch(function () {});
  }

  function closeMozPhab() {
    if (mozPhab.source) mozPhab.source.close();
    mozPhab.panel.remove();
    mozPhab = null;
  }

  // Running: Cancel (ctrl-c), and YES while it asks. Ended well: the panel goes. Ended badly: Close, once you read why.
  function renderMozPhab() {
    var m = mozPhab;
    if (m.exit === 0) return closeMozPhab();
    var term = m.term;
    var atEnd = term.scrollTop + term.clientHeight >= term.scrollHeight - 4;
    term.innerHTML = ansiHtml(m.output);
    if (atEnd) term.scrollTop = term.scrollHeight;
    var running = m.exit === undefined;
    var asking = running && PROMPT.test(plainText(m.output.slice(Math.max(m.answered, m.output.length - 200))));
    m.panel.querySelector(".mp-yes").hidden = !asking;
    m.panel.querySelector(".mp-stop").hidden = !running;
    m.panel.querySelector(".mp-close").hidden = running;
    m.panel.querySelector(".mp-status").textContent = running ? (m.id ? (asking ? "" : "Running…") : "Starting…") : m.exit === "lost" ? "Lost: the server doesn't know this run" : m.exit === "not started" ? "Not started" : "Ended with exit code " + m.exit;
    m.panel.querySelector(".mp-status").className = "mp-status" + (running ? "" : " bad");
    // Not taken from the command's field while you select in it.
    var focus = m.panel.querySelector(asking ? ".mp-yes" : running ? ".mp-stop" : ".mp-close");
    var at = document.activeElement;
    if (at !== focus && !(at && at.classList.contains("mp-cmd"))) focus.focus();
  }

  document.addEventListener(
    "keydown",
    function (event) {
      if (!mozPhab) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (mozPhab.exit === undefined) mozPhabInput("interrupt");
        else closeMozPhab();
      } else if (event.key === "Enter") {
        // Enter says what its focused button says (YES when it asks).
        event.preventDefault();
        event.stopPropagation();
        var b = document.activeElement;
        if (b && mozPhab.panel.contains(b) && b.tagName === "BUTTON" && !b.hidden) b.click();
      }
    },
    true,
  );

  // Its output as a terminal shows it: lines a carriage return goes back over keep what was written last, SGR colors
  // and styles become spans, other control sequences go.
  var ESC = /\x1b\[([0-9;?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b./g;
  var ANSI16 = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];

  function plainText(text) {
    return text.replace(ESC, "");
  }

  function color256(n) {
    if (n < 16) return ANSI16[n];
    if (n >= 232) {
      var g = 8 + (n - 232) * 10;
      return "rgb(" + g + "," + g + "," + g + ")";
    }
    n -= 16;
    var v = function (x) {
      return x ? 55 + x * 40 : 0;
    };
    return "rgb(" + v(Math.floor(n / 36)) + "," + v(Math.floor(n / 6) % 6) + "," + v(n % 6) + ")";
  }

  function escapeHtml(s) {
    return s.replace(/[&<>]/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;";
    });
  }

  function ansiHtml(text) {
    var lines = text.replace(/\r+\n/g, "\n").split("\n").map(function (line) {
      var parts = line.split("\r");
      // A line ending in \r is still showing what came before it.
      while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
      return parts[parts.length - 1];
    });
    var style = {};
    var out = "";
    var open = false;
    var apply = function (codes) {
      var c = codes === "" ? [0] : codes.split(";").map(Number);
      for (var i = 0; i < c.length; i++) {
        var n = c[i];
        if (n === 0) style = {};
        else if (n === 1) style.bold = true;
        else if (n === 2) style.dim = true;
        else if (n === 3) style.italic = true;
        else if (n === 4) style.underline = true;
        else if (n === 22) style.bold = style.dim = false;
        else if (n === 23) style.italic = false;
        else if (n === 24) style.underline = false;
        else if (n >= 30 && n <= 37) style.fg = ANSI16[n - 30];
        else if (n >= 90 && n <= 97) style.fg = ANSI16[n - 90 + 8];
        else if (n >= 40 && n <= 47) style.bg = ANSI16[n - 40];
        else if (n >= 100 && n <= 107) style.bg = ANSI16[n - 100 + 8];
        else if (n === 39) delete style.fg;
        else if (n === 49) delete style.bg;
        else if ((n === 38 || n === 48) && c[i + 1] === 5) {
          style[n === 38 ? "fg" : "bg"] = color256(c[i + 2]);
          i += 2;
        } else if ((n === 38 || n === 48) && c[i + 1] === 2) {
          style[n === 38 ? "fg" : "bg"] = "rgb(" + c[i + 2] + "," + c[i + 3] + "," + c[i + 4] + ")";
          i += 4;
        }
      }
    };
    var css = function () {
      var s = "";
      if (style.fg) s += "color:" + style.fg + ";";
      if (style.bg) s += "background:" + style.bg + ";";
      if (style.bold) s += "font-weight:bold;";
      if (style.dim) s += "opacity:.7;";
      if (style.italic) s += "font-style:italic;";
      if (style.underline) s += "text-decoration:underline;";
      return s;
    };
    lines.forEach(function (line, k) {
      if (k) out += "\n";
      var last = 0;
      line.replace(ESC, function (match, codes, final, at) {
        out += escapeHtml(line.slice(last, at));
        last = at + match.length;
        if (final !== "m") return match;
        if (open) out += "</span>";
        apply(codes);
        var s = css();
        open = Boolean(s);
        if (open) out += '<span style="' + s + '">';
        return match;
      });
      out += escapeHtml(line.slice(last));
    });
    if (open) out += "</span>";
    return out;
  }

  connect();
  refreshPending();
})();
