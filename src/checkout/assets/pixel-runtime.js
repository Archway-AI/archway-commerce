// The custom pixel sandbox's runtime. Inlined, by hash, into each pixel's sandbox page (src/pixels/custom.ts pixelFrame), before the
// pixel's own code. The page is an <iframe sandbox="allow-scripts">: its origin is opaque, so it has no cookies, no storage and no way into the
// checkout page. It gives the pixel Shopify's custom pixel globals: analytics.subscribe, customerPrivacy.subscribe, init, and browser
// (cookie, localStorage, sessionStorage), whose calls the checkout page answers over one MessageChannel (assets/pixels.js), and sendBeacon,
// which is a keepalive fetch made here, so it goes only where this page's policy lets it.
//
// The handshake: this page tells its parent it is ready; the parent answers once with `init` and a port. Only the first such message, from the
// parent window and the parent's origin, is taken. The pixel's code runs once it has `init`.
(function () {
  "use strict";
  var parentOrigin = new URL(location.href).origin;
  var STANDARD = ["checkout_started", "checkout_contact_info_submitted", "checkout_address_info_submitted", "checkout_shipping_info_submitted", "payment_info_submitted", "checkout_completed", "checkout_block_viewed", "checkout_block_interacted"];
  var MAX_PENDING = 64;
  var port = null;
  var pixel = null;
  var started = false;
  var nextId = 1;
  var pending = new Map();
  var subscribers = [];
  var consentHandlers = [];
  var init = {};

  function call(op, args) {
    return new Promise(function (resolve, reject) {
      if (!port) return reject(new Error("The page has not answered yet"));
      if (pending.size >= MAX_PENDING) return reject(new Error("Too many requests are waiting"));
      var id = nextId++;
      pending.set(id, { resolve: resolve, reject: reject });
      port.postMessage({ type: "call", id: id, op: op, args: args });
    });
  }

  function storage(area) {
    return Object.freeze({
      getItem: function (key) { return call(area + ".getItem", [String(key)]); },
      setItem: function (key, value) { return call(area + ".setItem", [String(key), String(value)]); },
      removeItem: function (key) { return call(area + ".removeItem", [String(key)]); },
      key: function (index) { return call(area + ".key", [Number(index)]); },
      length: function () { return call(area + ".length", []); },
      clear: function () { return call(area + ".clear", []); },
    });
  }

  var browser = Object.freeze({
    cookie: Object.freeze({
      get: function (name) { return call("cookie.get", name === undefined ? [] : [String(name)]); },
      set: function (cookieOrName, value) { return call("cookie.set", value === undefined ? [String(cookieOrName)] : [String(cookieOrName), String(value)]); },
    }),
    localStorage: storage("localStorage"),
    sessionStorage: storage("sessionStorage"),
    // Shopify deprecated sendBeacon for fetch with keepalive; existing pixels still call it. Made here, so this page's policy decides where it may go.
    sendBeacon: function (url, body) {
      try {
        return fetch(String(url), { method: "POST", body: body === undefined ? undefined : String(body), keepalive: true, mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer" })
          .then(function () { return true; }, function () { return false; });
      } catch (e) {
        return Promise.resolve(false);
      }
    },
  });

  var analytics = Object.freeze({
    subscribe: function (name, handler) {
      if (typeof handler !== "function") return;
      subscribers.push({ name: String(name), handler: handler });
    },
  });

  var customerPrivacy = Object.freeze({
    subscribe: function (name, handler) {
      if (name === "visitorConsentCollected" && typeof handler === "function") consentHandlers.push(handler);
    },
  });

  // all_custom_events matches nothing: these pages publish no custom events.
  function wants(name, eventName) {
    return name === eventName || name === "all_events" || (name === "all_standard_events" && STANDARD.indexOf(eventName) >= 0);
  }

  function onPort(e) {
    var m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "event" && m.event && typeof m.event.name === "string") {
      for (var i = 0; i < subscribers.length; i++) {
        if (wants(subscribers[i].name, m.event.name)) try { subscribers[i].handler(m.event); } catch (err) { /* one pixel handler's error stops nothing */ }
      }
    } else if (m.type === "consent" && m.customerPrivacy && typeof m.customerPrivacy === "object") {
      init.customerPrivacy = m.customerPrivacy;
      for (var j = 0; j < consentHandlers.length; j++) try { consentHandlers[j]({ customerPrivacy: m.customerPrivacy }); } catch (err) { /* as above */ }
    } else if (m.type === "result" && pending.has(m.id)) {
      var waiting = pending.get(m.id);
      pending.delete(m.id);
      if (m.ok) waiting.resolve(m.value);
      else waiting.reject(new Error(typeof m.error === "string" ? m.error : "Refused"));
    }
  }

  function start() {
    if (started || !port || !pixel) return;
    started = true;
    try { pixel(analytics, browser, init, customerPrivacy); } catch (err) { /* the pixel's own error */ }
    // The page sends the events that happened before this point once it hears this.
    port.postMessage({ type: "started" });
  }

  self.__archwayPixel = function (fn) {
    if (typeof fn !== "function" || pixel) return;
    pixel = fn;
    start();
  };

  addEventListener("message", function (e) {
    if (port || e.source !== parent || e.origin !== parentOrigin) return;
    var m = e.data;
    if (!m || m.type !== "archway:pixel:init" || !e.ports || !e.ports[0]) return;
    port = e.ports[0];
    port.onmessage = onPort;
    var given = m.init && typeof m.init === "object" ? m.init : {};
    init.context = given.context;
    init.data = given.data;
    init.customerPrivacy = given.customerPrivacy;
    start();
  });

  parent.postMessage({ type: "archway:pixel:ready" }, parentOrigin);
})();
