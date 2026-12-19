"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "tools", "plinko_observe.js"),
  "utf8"
);
const BET_URL = "https://duel.com/api/v2/games/plinko/bet";

function makeXHRClass() {
  return class FakeXHR {
    constructor() {
      this.listeners = Object.create(null);
      this.responseType = "";
      this.responseText = "";
      this.response = null;
      this.status = 0;
      this.openCalls = [];
      this.sendCalls = [];
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      if (!this.listeners[type].includes(fn)) this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners[type];
      if (!list) return;
      this.listeners[type] = list.filter((entry) => entry !== fn);
    }
    open(method, url) {
      this.openCalls.push(Array.from(arguments));
    }
    send(body) {
      this.sendCalls.push(Array.from(arguments));
    }
    emit(type) {
      const list = (this.listeners[type] || []).slice();
      for (const fn of list) fn.call(this, { type });
    }
  };
}

function completeXhr(xhr, options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, "status")) xhr.status = options.status;
  if (Object.prototype.hasOwnProperty.call(options, "responseType")) {
    xhr.responseType = options.responseType;
  }
  if (Object.prototype.hasOwnProperty.call(options, "response")) {
    xhr.response = options.response;
  }
  if (Object.prototype.hasOwnProperty.call(options, "responseText")) {
    xhr.responseText = options.responseText;
  }
  xhr.emit("load");
  xhr.emit("loadend");
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function createWorld(options = {}) {
  const href = options.href || "https://www.duel.com/plinko";
  const events = { drops: [], gaps: 0 };
  const calls = [];
  let respondWith = options.respondWith || (() => Promise.resolve(jsonResponse({
    success: true,
    data: { final_slot: 4 }
  })));
  const XHR = options.XHR || makeXHRClass();
  const originalOpen = XHR.prototype.open;
  const originalSend = XHR.prototype.send;
  const originalFetch = function (input, init) {
    calls.push({ args: Array.from(arguments), input, init, thisArg: this });
    return respondWith(input, init, calls.length);
  };
  const win = { URL, location: { href } };
  win.fetch = originalFetch;
  win.XMLHttpRequest = XHR;
  const context = vm.createContext({ window: win, URL });
  const observePlinko = vm.runInContext(
    SOURCE + "\n;observePlinko;",
    context,
    { filename: "tools/plinko_observe.js" }
  );
  const stop = observePlinko(
    (drop) => events.drops.push({ ...drop }),
    () => { events.gaps += 1; }
  );
  return {
    win,
    XHR,
    context,
    observePlinko,
    originalFetch,
    originalOpen,
    originalSend,
    calls,
    events,
    stop,
    setHref(value) { win.location.href = value; },
    setResponder(fn) { respondWith = fn; }
  };
}

test("detach restores fetch and XHR originals and ignores late callbacks", async () => {
  const pendingFetch = deferred();
  const pendingJson = deferred();
  const world = createWorld({
    respondWith: (_input, _init, count) => {
      if (count === 1) return pendingFetch.promise;
      const res = jsonResponse({ success: true, data: { final_slot: 2 } });
      const originalClone = res.clone.bind(res);
      res.clone = () => {
        const clone = originalClone();
        clone.json = () => pendingJson.promise;
        return clone;
      };
      return Promise.resolve(res);
    }
  });

  assert.notEqual(world.win.fetch, world.originalFetch);
  assert.notEqual(world.XHR.prototype.open, world.originalOpen);
  assert.notEqual(world.XHR.prototype.send, world.originalSend);

  // In-flight XHR completes after stop.
  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send("body");
  const late = world.win.fetch(BET_URL, { method: 'POST' });
  await world.win.fetch(BET_URL, { method: 'POST' });
  world.stop();
  world.stop();
  assert.equal(world.win.fetch, world.originalFetch);
  assert.equal(world.XHR.prototype.open, world.originalOpen);
  assert.equal(world.XHR.prototype.send, world.originalSend);
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 5 } }
  });

  // Late fetch resolution and late clone JSON after stop.
  pendingFetch.resolve(jsonResponse({ success: true, data: { final_slot: 3 } }));
  await late;
  await flush();

  pendingJson.resolve({ success: true, data: { final_slot: 6 } });
  await flush();

  assert.deepEqual(world.events, { drops: [], gaps: 0 });
});

test("fetch observes POST exact Duel endpoint with string, URL and Request inputs", async () => {
  const world = createWorld({
    respondWith: () => Promise.resolve(jsonResponse({
      success: true,
      data: { final_slot: 7, rows: 12, risk_level: 2 }
    }))
  });

  await world.win.fetch(BET_URL, { method: "POST" });
  await world.win.fetch(new URL("https://www.duel.com/api/v2/games/plinko/bet"), { method: "POST" });
  await world.win.fetch(new Request("https://duel.com/api/v2/games/plinko/bet", { method: "POST" }));
  await world.win.fetch("/api/v2/games/plinko/bet", { method: "post" });
  await flush();

  assert.equal(world.events.drops.length, 4);
  assert.deepEqual(world.events.drops[0], { slot: 7, rows: 12, risk: "medium" });
  assert.equal(world.events.gaps, 0);
});

test("fetch ignores wrong methods, origins, ports, schemes, paths and query strings", async () => {
  const badCases = [
    ["GET", "https://duel.com/api/v2/games/plinko/bet"],
    ["PUT", "https://duel.com/api/v2/games/plinko/bet"],
    ["POST", "http://duel.com/api/v2/games/plinko/bet"],
    ["POST", "https://evil.com/api/v2/games/plinko/bet"],
    ["POST", "https://sub.duel.com/api/v2/games/plinko/bet"],
    ["POST", "https://duel.com.evil.com/api/v2/games/plinko/bet"],
    ["POST", "https://duel.com:8443/api/v2/games/plinko/bet"],
    ["POST", "https://user:pass@duel.com/api/v2/games/plinko/bet"],
    ["POST", "https://duel.com/api/v2/games/plinko/bet/"],
    ["POST", "https://duel.com/api/v2/games/plinko/bet?extra=1"],
    ["POST", "https://duel.com/api/v2/games/dice/bet"],
    ["POST", "https://duel.com/api/v2/games/plinko/config"]
  ];
  for (const [method, url] of badCases) {
    const world = createWorld({
      respondWith: () => Promise.resolve(jsonResponse({
        success: true,
        data: { final_slot: 3 }
      }))
    });
    await world.win.fetch(url, { method, body: "secret" });
    await flush();
    assert.deepEqual(world.events, { drops: [], gaps: 0 }, `${method} ${url}`);
    assert.equal(world.calls.length, 1);
    assert.equal(world.calls[0].args[0], url);
    assert.equal(world.calls[0].args[1].body, "secret");
  }
});

test("within-range HTTP failures and explicit failures are ignored without gaps", async () => {
  const world = createWorld();
  const failures = [
    { status: 400, payload: { success: false, error: "bad" } },
    { status: 500, payload: { success: true, data: { final_slot: 4 } } },
    { status: 200, payload: { success: false, data: { final_slot: 4 } } },
    { status: 200, payload: { error: "locked" } }
  ];
  for (const failure of failures) {
    world.setResponder(() => Promise.resolve(jsonResponse(failure.payload, failure.status)));
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();
  assert.deepEqual(world.events, { drops: [], gaps: 0 });

  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send("body");
  completeXhr(xhr, {
    status: 503,
    responseType: "json",
    response: { success: true, data: { final_slot: 4 } }
  });
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: false, data: { final_slot: 4 } }
  });
  await flush();
  assert.deepEqual(world.events, { drops: [], gaps: 0 });
});

test("malformed successful fetch results call onGap and never invent a drop", async () => {
  const badPayloads = [
    null,
    [],
    "ok",
    { data: { final_slot: 4 } },
    { success: "true", data: { final_slot: 4 } },
    { success: true },
    { success: true, data: null },
    { success: true, data: {} },
    { success: true, data: { bucket_index: 4 } },
    { success: true, data: { final_slot: null } },
    { success: true, data: { final_slot: "4" } },
    { success: true, data: { final_slot: 4.5 } },
    { success: true, data: { final_slot: -1 } },
    { success: true, data: { final_slot: 17 } },
    { success: true, data: { final_slot: 4, rows: 3 } },
    { success: true, data: { final_slot: 4, rows: 17 } },
    { success: true, data: { final_slot: 4, rows: "12" } },
    { success: true, data: { final_slot: 4, rows: 12.5 } },
    { success: true, data: { final_slot: 13, rows: 12 } },
    { success: true, data: { final_slot: 4, risk_level: 4 } },
    { success: true, data: { final_slot: 4, risk_level: "extreme" } },
    { success: true, data: { final_slot: 4, round: { final_slot: 5 } } },
    { success: true, data: { rows: 12, risk_level: 2 } }
  ];
  for (const payload of badPayloads) {
    const world = createWorld({
      respondWith: () => Promise.resolve(jsonResponse(payload))
    });
    await world.win.fetch(BET_URL, { method: "POST" });
    await flush();
    assert.deepEqual(world.events, { drops: [], gaps: 1 }, JSON.stringify(payload));
  }
});

test("malformed successful XHR json and text results call onGap", async () => {
  const world = createWorld();
  const badTexts = ["", "not json", JSON.stringify({ success: true, data: {} })];
  for (const text of badTexts) {
    const xhr = new world.XHR();
    xhr.open("POST", BET_URL);
    xhr.send();
    completeXhr(xhr, { status: 200, responseType: "text", responseText: text });
  }
  const nullJson = new world.XHR();
  nullJson.open("POST", BET_URL);
  nullJson.send();
  completeXhr(nullJson, { status: 200, responseType: "json", response: null });
  await flush();
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, badTexts.length + 1);
});

test("fetch parse and clone failures fail closed with onGap", async () => {
  // Invalid JSON body through a real Response.
  const invalidJson = createWorld({
    respondWith: () => Promise.resolve(new Response("{bad", { status: 200 }))
  });
  await invalidJson.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.deepEqual(invalidJson.events, { drops: [], gaps: 1 });

  // clone() throwing.
  const cloneThrow = createWorld({
    respondWith: () => Promise.resolve({
      status: 200,
      clone() { throw new Error("already used"); }
    })
  });
  await cloneThrow.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.deepEqual(cloneThrow.events, { drops: [], gaps: 1 });

  // clone().json() rejecting.
  const jsonReject = createWorld({
    respondWith: () => Promise.resolve({
      status: 200,
      clone() { return { json: () => Promise.reject(new Error("bad json")) }; }
    })
  });
  await jsonReject.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.deepEqual(jsonReject.events, { drops: [], gaps: 1 });
});

test("fetch clones before the page consumes the body and preserves the original promise/args", async () => {
  const payload = { success: true, data: { final_slot: 9, rows: 12, risk_level: 1 } };
  const response = new Response(JSON.stringify(payload), { status: 200 });
  let cloneCalls = 0;
  const realClone = response.clone.bind(response);
  response.clone = () => {
    cloneCalls += 1;
    return realClone();
  };
  const deferredFetch = deferred();
  let seenInput;
  let seenInit;
  let bodyReads = 0;
  const world = createWorld({
    respondWith: function (input, init) {
      seenInput = input;
      seenInit = init;
      return deferredFetch.promise;
    }
  });
  const init = {
    method: "POST",
    get body() {
      bodyReads += 1;
      return "stake-body";
    }
  };
  const input = BET_URL;
  const returned = world.win.fetch(input, init);
  assert.equal(returned, deferredFetch.promise, "original promise identity preserved");
  deferredFetch.resolve(response);
  const pageResponse = await returned;
  // Our .then reaction was attached first and already cloned before page resumes.
  assert.equal(cloneCalls, 1);
  assert.equal(pageResponse.bodyUsed, false, "original body remains available to the page");
  assert.deepEqual(await pageResponse.json(), payload);
  await flush();

  assert.equal(seenInput, input);
  assert.equal(seenInit, init);
  assert.equal(world.calls[0].thisArg, world.win);
  assert.equal(bodyReads, 0, "observer must not read request body");
  assert.deepEqual(world.events.drops, [{ slot: 9, rows: 12, risk: "low" }]);
  assert.equal(world.events.gaps, 0);
});

test("response completion order is kept even when an earlier fetch decodes later", async () => {
  const slowJson = deferred();
  const world = createWorld();
  const firstFetch = deferred();
  let fetchIndex = 0;
  world.setResponder(() => {
    fetchIndex += 1;
    if (fetchIndex === 1) return firstFetch.promise;
    return Promise.resolve(jsonResponse({
      success: true,
      data: { final_slot: 2, rows: 12, risk_level: 2 }
    }));
  });

  const pending = world.win.fetch(BET_URL, { method: "POST" });
  // Response #1 completes first, but its cloned JSON resolves later.
  firstFetch.resolve({
    status: 200,
    clone() { return { json: () => slowJson.promise }; }
  });
  await pending;
  await flush();

  // Response #2 (fetch) and response #3 (XHR) complete while #1 still decodes.
  await world.win.fetch(BET_URL, { method: "POST" });
  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 8, rows: 12, risk_level: 3 } }
  });
  await flush();
  assert.equal(world.events.drops.length, 0, "later completions wait for the earlier decode");

  slowJson.resolve({ success: true, data: { final_slot: 1, rows: 12, risk_level: 1 } });
  await flush();
  assert.deepEqual(world.events.drops, [
    { slot: 1, rows: 12, risk: "low" },
    { slot: 2, rows: 12, risk: "medium" },
    { slot: 8, rows: 12, risk: "high" }
  ]);
});

test("board hints: data.final_slot, data.round.final_slot, risk ids/strings and missing hints", async () => {
  const world = createWorld();
  const payloads = [
    [{ success: true, data: { final_slot: 0, rows: 8, risk_level: 1 } }, { slot: 0, rows: 8, risk: "low" }],
    [{ success: true, data: { final_slot: 16, rows: 16, risk_level: 2 } }, { slot: 16, rows: 16, risk: "medium" }],
    [{ success: true, data: { final_slot: 8, rows: 8, risk_level: 3 } }, { slot: 8, rows: 8, risk: "high" }],
    [{ success: true, data: { final_slot: 3, risk_level: "LOW" } }, { slot: 3, rows: null, risk: "low" }],
    [{ success: true, data: { final_slot: 4, rows: 12, risk_level: "Medium" } }, { slot: 4, rows: 12, risk: "medium" }],
    [{ success: true, data: { round: { final_slot: 6, rows: 12, risk_level: 3 } } }, { slot: 6, rows: 12, risk: "high" }],
    [{ success: true, data: { round: { final_slot: 5, rows: 16 }, risk_level: "HIGH" } }, { slot: 5, rows: 16, risk: "high" }],
    [{ success: true, data: { final_slot: 2, round: { final_slot: 2, rows: 10, risk_level: 1 } } }, { slot: 2, rows: 10, risk: "low" }],
    [{ success: true, data: { final_slot: 4 } }, { slot: 4, rows: null, risk: null }],
    [{ success: true, data: { final_slot: 4, rows: null, risk_level: null } }, { slot: 4, rows: null, risk: null }]
  ];
  for (const [payload, expected] of payloads) {
    world.setResponder(() => Promise.resolve(jsonResponse(payload)));
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();
  assert.equal(world.events.gaps, 0);
  assert.deepEqual(world.events.drops, payloads.map((entry) => entry[1]));
  for (const drop of world.events.drops) {
    assert.deepEqual(Object.keys(drop).sort(), ["risk", "rows", "slot"]);
  }
});

test("XHR observes real text and json responseType without cross-reading", async () => {
  const world = createWorld();
  const xhr = new world.XHR();

  // responseType json must use .response and must not touch responseText.
  let textReads = 0;
  Object.defineProperty(xhr, "responseText", {
    configurable: true,
    get() {
      textReads += 1;
      throw new Error("responseText must not be read for json");
    }
  });
  xhr.open("POST", BET_URL);
  xhr.responseType = "json";
  xhr.send("body");
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 11, rows: 12, risk_level: 0 } }
  });
  await flush();
  assert.equal(textReads, 0);
  // risk_level 0 is malformed -> gap, not a drop.
  assert.deepEqual(world.events, { drops: [], gaps: 1 });

  const xhrText = new world.XHR();
  xhrText.open("POST", BET_URL);
  xhrText.send("body");
  completeXhr(xhrText, {
    status: 201,
    responseType: "text",
    responseText: JSON.stringify({ success: true, data: { final_slot: 11, rows: 12, risk_level: 2 } })
  });
  await flush();
  assert.deepEqual(world.events.drops, [{ slot: 11, rows: 12, risk: "medium" }]);
});

test("XHR send preserves body/args/return and supports method/path filtering", async () => {
  const world = createWorld();
  const xhr = new world.XHR();
  const body = { wager: "secret" };
  xhr.open("POST", "https://www.duel.com/api/v2/games/plinko/bet");
  const returned = xhr.send(body);
  assert.equal(returned, undefined);
  assert.equal(xhr.sendCalls.length, 1);
  assert.equal(xhr.sendCalls[0][0], body);
  assert.deepEqual(xhr.openCalls[0].slice(0, 2), [
    "POST",
    "https://www.duel.com/api/v2/games/plinko/bet"
  ]);
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 3 } }
  });

  // With no earlier async completion pending, XHR emission is immediate.
  assert.deepEqual(world.events.drops, [{ slot: 3, rows: null, risk: null }]);
  await flush();
  assert.deepEqual(world.events.drops, [{ slot: 3, rows: null, risk: null }]);

  const ignored = new world.XHR();
  ignored.open("GET", BET_URL);
  ignored.send();
  completeXhr(ignored, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 4 } }
  });
  const wrongPath = new world.XHR();
  wrongPath.open("POST", "https://evil.com/api/v2/games/plinko/bet");
  wrongPath.send();
  completeXhr(wrongPath, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 4 } }
  });
  await flush();
  assert.equal(world.events.drops.length, 1);
  assert.equal(world.events.gaps, 0);
});

test("XHR reuse and duplicate load events do not double count or leak stale responses", async () => {
  const world = createWorld();
  const xhr = new world.XHR();

  // First request completes and its load event is delivered twice.
  xhr.open("POST", BET_URL);
  xhr.send();
  xhr.status = 200;
  xhr.responseType = "json";
  xhr.response = { success: true, data: { final_slot: 2 } };
  xhr.emit("load");
  xhr.emit("load");
  xhr.emit("loadend");

  // Reuse the same XHR for a second target request.
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 7 } }
  });

  // Reopen and send again before the previous response completes; old listener must not fire.
  xhr.open("POST", BET_URL);
  xhr.send();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 9 } }
  });

  // Reuse for a non-Plinko request and complete it; nothing should be counted.
  xhr.open("GET", "https://duel.com/api/v2/games/plinko/config");
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 10 } }
  });
  await flush();

  assert.deepEqual(world.events.drops, [
    { slot: 2, rows: null, risk: null },
    { slot: 7, rows: null, risk: null },
    { slot: 9, rows: null, risk: null }
  ]);
  assert.equal(world.events.gaps, 0);
});

test("Plinko route is enforced at request time and response time", async () => {
  // Not on Plinko when fetch is called.
  const offRoute = createWorld({
    href: "https://duel.com/",
    respondWith: () => Promise.resolve(jsonResponse({
      success: true,
      data: { final_slot: 4 }
    }))
  });
  await offRoute.win.fetch("/api/v2/games/plinko/bet", { method: "POST" });
  await flush();
  assert.deepEqual(offRoute.events, { drops: [], gaps: 0 });

  // Leaves Plinko before XHR completes.
  const xhrWorld = createWorld();
  const xhr = new xhrWorld.XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  xhrWorld.setHref("https://duel.com/dice");
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 4 } }
  });
  await flush();
  assert.deepEqual(xhrWorld.events, { drops: [], gaps: 0 });

  // Leaves Plinko before a fetched response's clone JSON resolves.
  const slowJson = deferred();
  const fetchWorld = createWorld({
    respondWith: () => Promise.resolve({
      status: 200,
      clone() { return { json: () => slowJson.promise }; }
    })
  });
  const promise = fetchWorld.win.fetch(BET_URL, { method: "POST" });
  await promise;
  await flush();
  fetchWorld.setHref("https://duel.com/roulette");
  slowJson.resolve({ success: true, data: { final_slot: 4 } });
  await flush();
  assert.deepEqual(fetchWorld.events, { drops: [], gaps: 0 });

  // Trailing slash route is still Plinko; bad origin is not.
  const slashWorld = createWorld({ href: "https://duel.com/plinko/" });
  await slashWorld.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(slashWorld.events.drops.length, 1);
});


test("throwing onDrop/onGap callbacks do not affect fetch resolution or XHR response", async () => {
  const response = jsonResponse({ success: true, data: { final_slot: 4 } });

  const originalFetch = function () { return Promise.resolve(response); };
  const originalOpen = makeXHRClass();
  const XHR = originalOpen;
  const open = XHR.prototype.open;
  const send = XHR.prototype.send;
  const win = { URL, location: { href: "https://duel.com/plinko" }, fetch: originalFetch, XMLHttpRequest: XHR };
  const context = vm.createContext({ window: win, URL });
  const observePlinko = vm.runInContext(SOURCE + "\n;observePlinko;", context);
  const drops = [];
  const gaps = [];
  const stop = observePlinko(
    (drop) => { drops.push(drop); throw new Error("observer callback"); },
    () => { gaps.push(1); throw new Error("observer callback"); }
  );

  const result = await win.fetch(BET_URL, { method: "POST" });
  assert.equal(result, response);
  assert.equal(await result.json().then((v) => v.data.final_slot), 4);
  await flush();
  assert.equal(drops.length, 1);
  assert.equal(gaps.length, 0);

  const xhr = new XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: { success: true, data: { final_slot: 5 } }
  });
  await flush();
  assert.equal(drops.length, 2);
  assert.notEqual(XHR.prototype.open, open);
  assert.notEqual(XHR.prototype.send, send);
  stop();
  assert.equal(win.fetch, originalFetch);
  assert.equal(XHR.prototype.open, open);
  assert.equal(XHR.prototype.send, send);
});

test("observer installs no globals, does not touch WebSocket/history/legacy watcher, and keeps no XHR props", async () => {
  const baselineWin = {
    URL,
    location: { href: "https://duel.com/plinko" },
    fetch: function baselineFetch() {},
    XMLHttpRequest: makeXHRClass()
  };
  const before = Object.keys(baselineWin).sort();
  const fresh = createWorld();
  const keysAfter = Object.keys(fresh.win).sort();
  assert.deepEqual(keysAfter, before);

  assert.equal(fresh.win.WebSocket, undefined);
  assert.equal(fresh.win.history, undefined);
  assert.equal(fresh.win.__duelPlinko, undefined);
  assert.equal(fresh.win.__duelPlinkoOverlay, undefined);
  assert.equal(fresh.win.__duelPlinkoHooked, undefined);

  const xhr = new fresh.XHR();
  const ownBefore = Object.keys(xhr).sort();
  xhr.open("POST", BET_URL);
  xhr.send("body");
  const ownAfter = Object.keys(xhr).sort();
  assert.deepEqual(ownAfter, ownBefore);
  fresh.stop();
});

test("stop is idempotent and preserves a later external fetch wrapper", async () => {
  const world = createWorld();
  const other = function otherFetch() { return Promise.resolve(); };
  world.win.fetch = other;
  world.stop();
  assert.equal(world.win.fetch, other);
  // XHR originals still restored.
  assert.equal(world.XHR.prototype.open, world.originalOpen);
  assert.equal(world.XHR.prototype.send, world.originalSend);
});
test('redirected results are not read, including XHR responseURL', async () => {
  const world = createWorld();
  let reads = 0;
  world.setResponder(() => Promise.resolve({
    status: 200, redirected: true, url: BET_URL, clone() { reads++; }
  }));
  await world.win.fetch(BET_URL, {method: 'POST'});
  const xhr = new world.XHR();
  xhr.open('POST', BET_URL);
  xhr.send();
  xhr.responseURL = 'https://duel.com/other';
  Object.defineProperty(xhr, 'responseText', {get() { reads++; }});
  completeXhr(xhr, {status: 200});
  await flush();
  assert.equal(reads, 0);
  assert.deepEqual(world.events, {drops: [], gaps: 0});
});

test('a stalled clone yields a gap, then ordered results; late decode is ignored', async () => {
  const slow = deferred();
  const world = createWorld({respondWith: () => Promise.resolve({
    status: 200, clone: () => ({json: () => slow.promise})
  })});
  let expire;
  world.win.setTimeout = fn => { expire = fn; };
  await world.win.fetch(BET_URL, {method: 'POST'});
  const xhr = new world.XHR();
  xhr.open('POST', BET_URL);
  xhr.send();
  completeXhr(xhr, {status: 200, responseType: 'json', response: {success:true, data:{final_slot:4}}});
  assert.equal(world.events.drops.length, 0);
  expire();
  slow.resolve({success: true, data: {final_slot: 8}});
  await flush();
  assert.deepEqual(world.events, {drops: [{slot: 4, rows: null, risk: null}], gaps: 1});
});

function plainClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createExtendedWorld(options = {}) {
  const href = options.href || "https://www.duel.com/plinko";
  const events = {
    drops: [],
    gaps: 0,
    gapContexts: [],
    dropContexts: [],
    duplicates: [],
    configs: []
  };
  const calls = [];
  let respondWith = options.respondWith || (() => Promise.resolve(jsonResponse({
    success: true,
    data: { final_slot: 4 }
  })));
  const XHR = options.XHR || makeXHRClass();
  const originalOpen = XHR.prototype.open;
  const originalSend = XHR.prototype.send;
  const originalFetch = function (input, init) {
    calls.push({ args: Array.from(arguments), input, init, thisArg: this });
    return respondWith(input, init, calls.length);
  };
  const win = { URL, location: { href } };
  win.fetch = originalFetch;
  win.XMLHttpRequest = XHR;
  const context = vm.createContext({ window: win, URL });
  const observePlinko = vm.runInContext(
    SOURCE + "\n;observePlinko;",
    context,
    { filename: "tools/plinko_observe.js" }
  );
  const observeOptions = {
    extended: true,
    onDuplicate: (roundId) => events.duplicates.push(roundId),
    onConfig: (config) => events.configs.push(plainClone(config)),
    ...(options.observeOptions || {})
  };
  const stop = observePlinko(
    (drop, ctx) => {
      events.drops.push({ ...drop });
      events.dropContexts.push(ctx);
    },
    (_reason, ctx) => {
      events.gaps += 1;
      events.gapContexts.push(ctx);
    },
    options.checkPage,
    observeOptions
  );
  const rawGetStats = stop.getStats;
  stop.getStats = () => plainClone(rawGetStats());
  return {
    win,
    XHR,
    context,
    observePlinko,
    originalFetch,
    originalOpen,
    originalSend,
    calls,
    events,
    stop,
    setHref(value) { win.location.href = value; },
    setResponder(fn) { respondWith = fn; }
  };
}

function requestUrl(input) {
  return typeof input === "string" ? input : input?.url ?? input?.href;
}

const EXTENDED_DROP_KEYS = [
  "balAfter", "cur", "mult", "payout", "risk", "roundId",
  "rows", "slot", "stake", "ts", "verifiedMoney"
];

test('previously parsed JSON must not pass rounded monetary numbers off as exact', async () => {
  const raw = '{"success":true,"data":{"currency":"SOL","final_slot":6,' +
    '"stake":1.000000000000000001,"payout":1,"balance_after":3.000000000000000001}}';
  const parsed = JSON.parse(raw);
  assert.equal(parsed.data.stake, parsed.data.payout, 'browser lost one atom');
  const world = createExtendedWorld({respondWith: async () => ({
    status: 200, clone: () => ({json: async () => parsed})
  })});
  const emit = (responseType, response, responseText) => {
    const xhr = new world.XHR();
    xhr.open('POST', BET_URL);
    xhr.send();
    completeXhr(xhr, {status:200, responseType, response, responseText});
  };
  emit('text', null, raw);
  emit('json', parsed);
  emit('json', {success:true, data:{...parsed.data, stake:'1.000000000000000001', payout:'1'}});
  await world.win.fetch(BET_URL,{method:'POST'});
  await flush();
  const [text, obj, strings, fallback] = world.events.drops;
  assert.equal(world.events.gaps, 0);
  assert.equal(text.stake, '1.000000000000000001');
  assert.equal(text.balAfter, '3.000000000000000001');
  assert.equal(text.verifiedMoney, true);
  for (const drop of [obj, fallback]) {
    assert.equal(drop.slot, 6);
    assert.equal(drop.verifiedMoney, false);
    assert.equal(drop.stake, null);
    assert.equal(drop.payout, null);
    assert.equal(drop.balAfter, null);
  }
  assert.equal(strings.verifiedMoney, true);
  assert.equal(strings.stake, text.stake);
  assert.equal(strings.balAfter, null);
  world.stop();
});

test("extended mode projects synthetic contract and explicit allowlisted fields", async () => {
  const payloads = [
    {
      success: true,
      data: {
        id: "r1",
        rows: 12,
        risk_level: 2,
        final_slot: 6,
        amount_currency: "0.000000000000000001",
        amount_won: "0",
        currency: 109,
        balance_after: "10"
      }
    },
    {
      success: true,
      data: {
        final_slot: 4,
        round: {
          id: 12345,
          rows: 12,
          risk_level: 1,
          stake: "0.5",
          payout: "1.25",
          currency: "sol",
          balance_after: "2.0"
        }
      }
    },
    {
      success: true,
      data: {
        final_slot: 8,
        rows: 12,
        risk_level: 3,
        id: "r3",
        amount_currency: 0.1,
        amount_won: 0.3,
        profit: "0.2",
        multiplier: 3,
        currency: 101,
        balance_after: "1.5"
      }
    },
    {
      success: true,
      data: {
        final_slot: 0,
        rows: 8,
        risk_level: "low",
        round_id: "abc_-9",
        amount_currency: "1",
        amount_won: "2",
        balance_type: 118,
        payout_multiplier: "2",
        mult: 2,
        balance_after: "3"
      }
    },
    {
      success: true,
      data: {
        final_slot: 2,
        rows: 10,
        risk_level: "low",
        stake: "1",
        payout: 0,
        mult: 0,
        currency: 109,
        balance_after: 0
      }
    }
  ];
  let index = 0;
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(jsonResponse(payloads[index++]))
  });
  assert.deepEqual(Object.keys(world.win).sort(), ["URL", "XMLHttpRequest", "fetch", "location"]);
  assert.equal(world.win.WebSocket, undefined);
  assert.equal(world.win.history, undefined);

  let bodyReads = 0;
  let headerReads = 0;
  const init = {
    method: "POST",
    get body() { bodyReads += 1; return "BodySecret"; },
    get headers() { headerReads += 1; return { Authorization: "Bearer Nope" }; }
  };
  await world.win.fetch(BET_URL, init);
  await world.win.fetch(new URL(BET_URL), { method: "POST" });
  await world.win.fetch(new Request(BET_URL, { method: "POST" }));
  const xhrJson = new world.XHR();
  xhrJson.open("POST", BET_URL);
  xhrJson.send("Body");
  completeXhr(xhrJson, { status: 200, responseType: "json", response: payloads[3] });
  const xhrText = new world.XHR();
  xhrText.open("POST", BET_URL);
  xhrText.send("Body");
  completeXhr(xhrText, {
    status: 200,
    responseType: "text",
    responseText: JSON.stringify(payloads[4])
  });
  await flush();

  assert.equal(bodyReads, 0);
  assert.equal(headerReads, 0);
  assert.equal(world.events.gaps, 0);
  assert.equal(world.events.drops.length, 5);
  const expected = [
    {
      slot: 6, rows: 12, risk: "medium", roundId: "r1",
      stake: "0.000000000000000001", payout: 0, mult: null,
      cur: "SOL", balAfter: 10, verifiedMoney: true
    },
    {
      slot: 4, rows: 12, risk: "low", roundId: "12345",
      stake: 0.5, payout: 1.25, mult: null,
      cur: "SOL", balAfter: 2, verifiedMoney: true
    },
    {
      slot: 8, rows: 12, risk: "high", roundId: "r3",
      stake: 0.1, payout: 0.3, mult: 3,
      cur: "BTC", balAfter: 1.5, verifiedMoney: true
    },
    {
      slot: 0, rows: 8, risk: "low", roundId: "abc_-9",
      stake: 1, payout: 2, mult: 2,
      cur: "DOT", balAfter: 3, verifiedMoney: true
    },
    {
      slot: 2, rows: 10, risk: "low", roundId: null,
      stake: 1, payout: 0, mult: 0,
      cur: "SOL", balAfter: 0, verifiedMoney: true
    }
  ];
  expected.forEach((want, i) => {
    const drop = world.events.drops[i];
    assert.deepEqual(Object.keys(drop).sort(), EXTENDED_DROP_KEYS);
    for (const [key, value] of Object.entries(want)) {
      assert.equal(drop[key], value, `drop ${i} ${key}`);
    }
    assert.equal(typeof drop.ts, "number");
    assert.ok(Number.isFinite(drop.ts));
  });

  const codes = [
    "BTC", "BCH", "ETH", "LTC", "USDT", "USDC", "BNB", "TRX", "SOL",
    "XRP", "DOGE", "ADA", "LINK", "AVAX", "XLM", "TON", "HBAR", "DOT"
  ];
  const start = world.events.drops.length;
  for (let id = 101; id <= 118; id++) {
    world.setResponder(() => Promise.resolve(jsonResponse({
      success: true,
      data: {
        final_slot: 1, rows: 8, risk_level: 1,
        amount_currency: "1", amount_won: "2", currency: id
      }
    })));
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  const stringCodes = [["sol", "SOL"], ["Eth", "ETH"], ["usdt", "USDT"], ["DOT", "DOT"]];
  for (const [raw, normalized] of stringCodes) {
    world.setResponder(() => Promise.resolve(jsonResponse({
      success: true,
      data: {
        final_slot: 1, rows: 8, risk_level: 1,
        amount_currency: "1", amount_won: "2", currency: raw
      }
    })));
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  world.setResponder(() => Promise.resolve(jsonResponse({
    success: true,
    data: {
      final_slot: 1, rows: 8, risk_level: 1,
      amount_currency: "1", amount_won: "2", balance_type_name: "SOL"
    }
  })));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  const mapped = world.events.drops.slice(start);
  assert.deepEqual(
    mapped.map((drop) => drop.cur),
    [...codes, ...stringCodes.map((entry) => entry[1]), "SOL"]
  );
  assert.ok(mapped.every((drop) => drop.verifiedMoney === true));
  assert.equal(world.events.gaps, 0);
});

test("extended mode never invents payout from untrusted fields or zero stake", async () => {
  const payloads = [
    {
      success: true,
      data: {
        final_slot: 3, rows: 12, risk_level: 2, id: "lone-1",
        amount_currency: "1.5", balance_type: 105, payout_multiplier: 2,
        balance_after: "10", balance: "999", amount_coins: "500",
        win_amount: "999", paid: "999", amount: "999", bet: "999",
        profit: "0.5"
      }
    },
    {
      success: true,
      data: {
        final_slot: 4, rows: 12, risk_level: 2, id: "explicit-2",
        amount_currency: "1", amount_won: "2", win_amount: "999",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 5, rows: 12, risk_level: 2, id: "profit-only",
        stake: "1", profit: "0.5", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 6, rows: 12, risk_level: 2, id: "zero-stake",
        amount_currency: "0", amount_won: "1", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 7, rows: 12, risk_level: 2, id: "bad-stake",
        stake: "abc", payout: "1", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 8, rows: 12, risk_level: 2, id: "no-payout",
        amount_currency: "1", currency: 109
      }
    },
    {
      success: true,
      data: {
        final_slot: 9, rows: 12, risk_level: 2, id: "zero-payout",
        stake: "1", payout: "0", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 10, rows: 12, risk_level: 2, id: "bad-profit",
        stake: "1", payout: "2", currency: "SOL", profit: true
      }
    },
    {
      success: true,
      data: {
        final_slot: 11, rows: 12, risk_level: 2, id: "bad-mult",
        stake: "1", payout: "2", currency: "SOL", multiplier: "abc"
      }
    }
  ];
  let index = 0;
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(jsonResponse(payloads[index++]))
  });
  for (let i = 0; i < payloads.length; i++) {
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();

  assert.equal(world.events.gaps, 0);
  assert.equal(world.events.drops.length, 9);
  for (const drop of world.events.drops) {
    assert.deepEqual(Object.keys(drop).sort(), EXTENDED_DROP_KEYS);
  }
  const [
    lone, explicit, profitOnly, zeroStake, badStake,
    noPayout, zeroPayout, badProfit, badMult
  ] = world.events.drops;
  assert.equal(lone.slot, 3);
  assert.equal(lone.stake, 1.5);
  assert.equal(lone.payout, null);
  assert.equal(lone.mult, 2);
  assert.equal(lone.cur, "USDT");
  assert.equal(lone.balAfter, 10);
  assert.equal(lone.verifiedMoney, false);

  assert.equal(explicit.stake, 1);
  assert.equal(explicit.payout, 2);
  assert.equal(explicit.verifiedMoney, true);

  assert.equal(profitOnly.stake, 1);
  assert.equal(profitOnly.payout, null);
  assert.equal(profitOnly.cur, "SOL");
  assert.equal(profitOnly.verifiedMoney, false);

  assert.equal(zeroStake.slot, 6);
  assert.equal(zeroStake.stake, null);
  assert.equal(zeroStake.payout, 1);
  assert.equal(zeroStake.cur, "SOL");
  assert.equal(zeroStake.verifiedMoney, false);

  assert.equal(badStake.slot, 7);
  assert.equal(badStake.stake, null);
  assert.equal(badStake.payout, 1);
  assert.equal(badStake.verifiedMoney, false);

  assert.equal(noPayout.stake, 1);
  assert.equal(noPayout.payout, null);
  assert.equal(noPayout.cur, "SOL");
  assert.equal(noPayout.verifiedMoney, false);

  assert.equal(zeroPayout.payout, 0);
  assert.equal(zeroPayout.verifiedMoney, true);

  for (const drop of [badProfit, badMult]) {
    assert.equal(drop.stake, 1);
    assert.equal(drop.payout, null);
    assert.equal(drop.mult, null);
    assert.equal(drop.cur, "SOL");
    assert.equal(drop.verifiedMoney, false);
  }
  assert.equal(badProfit.slot, 10);
  assert.equal(badMult.slot, 11);
});

test("extended mode rejects conflicting aliases and fields while keeping valid slots", async () => {
  const payloads = [
    {
      success: true,
      data: {
        final_slot: 3, rows: 12, risk_level: 2, id: "base-conflict",
        round: { final_slot: 4 }
      }
    },
    {
      success: true,
      data: {
        final_slot: 1, rows: 12, risk_level: 2, id: "id-a",
        amount_currency: "1", amount_won: "2", currency: "SOL",
        round: { id: "id-b" }
      }
    },
    {
      success: true,
      data: {
        final_slot: 2, rows: 12, risk_level: 2, id: "cur-conflict",
        stake: "1", payout: "2", currency: 109, balance_type: 101
      }
    },
    {
      success: true,
      data: {
        final_slot: 3, rows: 12, risk_level: 2, id: "cur-name-conflict",
        stake: "1", payout: "2", currency: "SOL", balance_type_name: "BTC"
      }
    },
    {
      success: true,
      data: {
        final_slot: 4, rows: 12, risk_level: 2, id: "stake-alias-conflict",
        amount_currency: "0.000000000000000001", stake: "0.000000000000000002",
        payout: "1", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 5, rows: 12, risk_level: 2, id: "stake-root-conflict",
        amount_currency: "1", payout: "2", currency: "SOL",
        round: { amount_currency: "2" }
      }
    },
    {
      success: true,
      data: {
        final_slot: 6, rows: 12, risk_level: 2, id: "payout-alias-conflict",
        stake: "1", amount_won: "1", payout: "2", multiplier: "2",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 7, rows: 12, risk_level: 2, id: "profit-conflict",
        stake: "1", payout: "2", profit: "0.5", multiplier: "2",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 8, rows: 12, risk_level: 2, id: "mult-conflict",
        stake: "1", payout: "2", multiplier: "5", profit: "1",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 9, rows: 12, risk_level: 2, id: "balance-alias-conflict",
        stake: "1", payout: "2", currency: "SOL",
        balance_after: "3", round: { balance_after: "4" }
      }
    },
    {
      success: true,
      data: {
        final_slot: 12, rows: 12, risk_level: 2, id: "new-balance-ignored",
        stake: "1", payout: "2", currency: "SOL", new_balance: "3"
      }
    },
    {
      success: true,
      data: {
        final_slot: 10, rows: 12, risk_level: 2, id: "payout-root-conflict",
        stake: "1", amount_won: "1", currency: "SOL",
        round: { amount_won: "2" }
      }
    },
    {
      success: true,
      data: {
        final_slot: 11, rows: 12, risk_level: 2, id: "consistent-root",
        stake: "1", payout: "2", profit: "1", multiplier: "2",
        currency: "SOL", balance_after: "5",
        round: {
          id: "consistent-root", stake: "1", payout: "2",
          currency: 109, balance_after: 5
        }
      }
    }
  ];
  let index = 0;
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(jsonResponse(payloads[index++]))
  });
  for (let i = 0; i < payloads.length; i++) {
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();

  assert.equal(world.events.gaps, 2);
  assert.equal(world.events.drops.length, 11);
  const drops = world.events.drops;
  const byId = (id) => drops.find((drop) => drop.roundId === id);

  // Base slot and conflicting id are gaps; every financial conflict keeps its slot.
  assert.equal(drops.some((drop) => drop.slot === 1), false);
  assert.equal(drops[0].roundId, "cur-conflict");
  assert.equal(drops[0].slot, 2);

  assert.equal(byId("cur-conflict").cur, null);
  assert.equal(byId("cur-conflict").verifiedMoney, false);
  assert.equal(byId("cur-conflict").stake, 1);
  assert.equal(byId("cur-conflict").payout, 2);

  assert.equal(byId("cur-name-conflict").cur, null);
  assert.equal(byId("cur-name-conflict").verifiedMoney, false);

  assert.equal(byId("stake-alias-conflict").stake, null);
  assert.equal(byId("stake-alias-conflict").payout, 1);
  assert.equal(byId("stake-alias-conflict").verifiedMoney, false);

  assert.equal(byId("stake-root-conflict").stake, null);
  assert.equal(byId("stake-root-conflict").payout, 2);
  assert.equal(byId("stake-root-conflict").verifiedMoney, false);
  assert.equal(byId("stake-root-conflict").slot, 5);

  assert.equal(byId("payout-alias-conflict").payout, null);
  assert.equal(byId("payout-alias-conflict").mult, null);
  assert.equal(byId("payout-alias-conflict").stake, 1);
  assert.equal(byId("payout-alias-conflict").verifiedMoney, false);

  for (const id of ["profit-conflict", "mult-conflict"]) {
    const drop = byId(id);
    assert.equal(drop.payout, null, id);
    assert.equal(drop.mult, null, id);
    assert.equal(drop.stake, 1, id);
    assert.equal(drop.cur, "SOL", id);
    assert.equal(drop.verifiedMoney, false, id);
  }

  assert.equal(byId("balance-alias-conflict").balAfter, null);
  assert.equal(byId("balance-alias-conflict").verifiedMoney, true);
  assert.equal(byId("new-balance-ignored").balAfter, null);
  assert.equal(byId("new-balance-ignored").verifiedMoney, true);

  assert.equal(byId("payout-root-conflict").payout, null);
  assert.equal(byId("payout-root-conflict").verifiedMoney, false);
  assert.equal(byId("payout-root-conflict").slot, 10);

  const consistent = drops[drops.length - 1];
  assert.equal(consistent.roundId, "consistent-root");
  assert.equal(consistent.stake, 1);
  assert.equal(consistent.payout, 2);
  assert.equal(consistent.profit, undefined);
  assert.equal(consistent.mult, 2);
  assert.equal(consistent.cur, "SOL");
  assert.equal(consistent.balAfter, 5);
  assert.equal(consistent.verifiedMoney, true);
  assert.deepEqual(world.stop.getStats(), {
    active: true,
    pendingCount: 0,
    emittedDrops: 11,
    gaps: 2,
    duplicates: 0,
    connected: true
  });
});

test("extended mode preserves exact decimal wire and rejects overly precise values", async () => {
  const payloads = [
    {
      success: true,
      data: {
        final_slot: 1, rows: 8, risk_level: 1, id: "prec-1",
        amount_currency: "0.000000000000000001",
        amount_won: "0.000000000000000003",
        profit: "0.000000000000000002",
        currency: 109,
        balance_after: "0.000000000000000010"
      }
    },
    {
      success: true,
      data: {
        final_slot: 2, rows: 8, risk_level: 1, id: "prec-2",
        amount_currency: 0.1, amount_won: 0.3, profit: "0.2",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 3, rows: 8, risk_level: 1, id: "prec-3",
        amount_currency: "0.123456789012345678",
        amount_won: "0.123456789012345678",
        currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 4, rows: 8, risk_level: 1, id: "prec-4",
        amount_currency: "0.1234567890123456789",
        amount_won: "0.2", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 5, rows: 8, risk_level: 1, id: "prec-5",
        amount_currency: 1e-19, amount_won: "0.2", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 6, rows: 8, risk_level: 1, id: "prec-6",
        amount_currency: "0.0100", amount_won: "2.000", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 7, rows: 8, risk_level: 1, id: "prec-7",
        amount_currency: "9007199254740993", amount_won: "1", currency: "SOL"
      }
    },
    {
      success: true,
      data: {
        final_slot: 8, rows: 8, risk_level: 1, id: "prec-8",
        amount_currency: 1e-18, amount_won: "0", currency: "SOL"
      }
    }
  ];
  const malformed = ["NaN", "Infinity", " 1", "+1", "1.", "-1", true, { amount: "1" }];
  for (let i = 0; i < malformed.length; i++) {
    payloads.push({
      success: true,
      data: {
        final_slot: 0, rows: 8, risk_level: 1, id: "bad-" + i,
        amount_currency: malformed[i], amount_won: "1", currency: "SOL"
      }
    });
  }
  let index = 0;
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(jsonResponse(payloads[index++]))
  });
  for (let i = 0; i < payloads.length; i++) {
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();

  assert.equal(world.events.gaps, 0);
  assert.equal(world.events.drops.length, payloads.length);
  const byId = (id) => world.events.drops.find((drop) => drop.roundId === id);
  const d1 = byId("prec-1");
  assert.equal(d1.stake, "0.000000000000000001");
  assert.equal(d1.payout, "0.000000000000000003");
  assert.equal(d1.balAfter, "0.00000000000000001");
  assert.equal(d1.verifiedMoney, true);

  const d2 = byId("prec-2");
  assert.equal(d2.stake, 0.1);
  assert.equal(d2.payout, 0.3);
  assert.equal(d2.verifiedMoney, true, "BigInt subtraction makes 0.3 - 0.1 equal 0.2");

  const d3 = byId("prec-3");
  assert.equal(d3.stake, "0.123456789012345678");
  assert.equal(d3.payout, "0.123456789012345678");
  assert.equal(d3.verifiedMoney, true);

  const d4 = byId("prec-4");
  assert.equal(d4.stake, null);
  assert.equal(d4.verifiedMoney, false);

  const d5 = byId("prec-5");
  assert.equal(d5.stake, null);
  assert.equal(d5.verifiedMoney, false);

  const d6 = byId("prec-6");
  assert.equal(d6.stake, 0.01);
  assert.equal(d6.payout, 2);
  assert.equal(d6.verifiedMoney, true);

  const d7 = byId("prec-7");
  assert.equal(d7.stake, "9007199254740993");
  assert.equal(d7.verifiedMoney, true);

  const d8 = byId("prec-8");
  assert.equal(d8.stake, 1e-18);
  assert.equal(d8.payout, 0);
  assert.equal(d8.verifiedMoney, true);

  malformed.forEach((_value, i) => {
    const drop = byId("bad-" + i);
    assert.equal(drop.stake, null, `malformed stake ${i}`);
    assert.equal(drop.slot, 0);
    assert.equal(drop.verifiedMoney, false);
  });
});

test("extended mode suppresses duplicate roundIds unless storeDedup is enabled", async () => {
  const payload = {
    success: true,
    data: {
      final_slot: 2, rows: 12, risk_level: 2, id: "dup-round-1",
      amount_currency: "0.1", amount_won: "0.2", currency: "SOL"
    }
  };
  const world = createExtendedWorld();
  world.setResponder(() => Promise.resolve(jsonResponse(payload)));
  await world.win.fetch(BET_URL, { method: "POST" });
  await world.win.fetch(BET_URL, { method: "POST" });
  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "json",
    response: {
      success: true,
      data: { final_slot: 9, rows: 12, risk_level: 2, round_id: "dup-round-1" }
    }
  });
  const xhr2 = new world.XHR();
  xhr2.open("POST", BET_URL);
  xhr2.send();
  completeXhr(xhr2, {
    status: 200,
    responseType: "text",
    responseText: JSON.stringify({
      success: true,
      data: { final_slot: 8, rows: 12, risk_level: 2, round: { id: "dup-round-1" } }
    })
  });
  await flush();
  assert.equal(world.events.drops.length, 1);
  assert.equal(world.events.drops[0].slot, 2);
  assert.deepEqual(world.events.duplicates, ["dup-round-1", "dup-round-1", "dup-round-1"]);

  world.setResponder(() => Promise.resolve(jsonResponse({
    success: true,
    data: { final_slot: 4, rows: 12, risk_level: 2 }
  })));
  await world.win.fetch(BET_URL, { method: "POST" });
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(world.events.drops.length, 3);
  assert.deepEqual(world.stop.getStats(), {
    active: true,
    pendingCount: 0,
    emittedDrops: 3,
    gaps: 0,
    duplicates: 3,
    connected: true
  });

  const storeWorld = createExtendedWorld({
    observeOptions: { storeDedup: true }
  });
  storeWorld.setResponder(() => Promise.resolve(jsonResponse(payload)));
  await storeWorld.win.fetch(BET_URL, { method: "POST" });
  await storeWorld.win.fetch(BET_URL, { method: "POST" });
  const storeXhr = new storeWorld.XHR();
  storeXhr.open("POST", BET_URL);
  storeXhr.send();
  completeXhr(storeXhr, {
    status: 200,
    responseType: "json",
    response: payload
  });
  await flush();
  assert.equal(storeWorld.events.drops.length, 3);
  assert.deepEqual(storeWorld.events.duplicates, []);
  assert.deepEqual(storeWorld.stop.getStats(), {
    active: true,
    pendingCount: 0,
    emittedDrops: 3,
    gaps: 0,
    duplicates: 0,
    connected: true
  });
  storeWorld.stop();
});

test("extended mode strips seeds, tokens and PII and ignores user/metadata hooks", async () => {
  const CONFIG_URL = "https://duel.com/api/v2/games/plinko/config";
  const USER_URL = "https://www.duel.com/api/v2/user";
  const METADATA_URL = "https://duel.com/api/v2/metadata";
  const secrets = [
    "SECRET_CLIENT_SEED_9f2a",
    "SECRET_SERVER_SEED_4c11",
    "SECRET_SECURITY_TOKEN_7a7a",
    "SECRET_USERNAME_123",
    "SECRET_EMAIL_456",
    "SECRET_SESSION_789",
    "SECRET_COOKIE_abc",
    "SECRET_AUTH_Bearer_xyz",
    "SECRET_USER_ID_555",
    "SECRET_DEVICE_666",
    "SECRET_AMOUNT_COINS_111",
    "SECRET_WIN_AMOUNT_222",
    "SECRET_BALANCE_333",
    "SECRET_PAID_444",
    "SECRET_PROFIT_555"
  ];
  const [
    clientSeed, serverSeed, securityToken, username, email,
    sessionId, cookie, authorization, userId, deviceId,
    amountCoins, winAmountValue, balanceValue, paidValue, profitValue
  ] = secrets;
  const arr9 = ["1", "2", "3", "4", "5", "4", "3", "2", "1"];
  const prob9 = [0.1, 0.1, 0.1, 0.1, 0.2, 0.1, 0.1, 0.1, 0.1];
  const betPayload = {
    success: true,
    data: {
      final_slot: 6,
      rows: 14,
      risk_level: 3,
      id: "clean-round-77",
      amount_currency: "0.5",
      amount_won: "1.25",
      multiplier: 2.5,
      currency: 103,
      balance_after: "2.0",
      client_seed: clientSeed,
      server_seed: serverSeed,
      security_token: securityToken,
      username,
      email,
      session_id: sessionId,
      cookie,
      authorization,
      user_id: userId,
      device_id: deviceId,
      kyc: { status: "verified", email },
      amount_coins: amountCoins,
      win_amount: winAmountValue,
      balance: balanceValue,
      paid: paidValue,
      profit: profitValue
    }
  };
  const configPayload = {
    success: true,
    data: {
      payout_tables: { "8": { low: arr9, medium: arr9, high: arr9 } },
      probabilities: {
        "8": { low: prob9, medium: prob9, high: prob9, note: "SECRET_NOTE" },
        client_seed: 98765,
        token: 111
      },
      username,
      email,
      session_id: sessionId,
      security_token: securityToken,
      authorization
    }
  };
  const userPayload = {
    success: true,
    data: {
      balances: [
        { currency: "SOL", balance: "1.25", email, user_id: userId },
        { currency: 101, balance: 0.5, security_token: securityToken }
      ],
      username,
      email,
      user_id: userId,
      session_id: sessionId,
      security_token: securityToken,
      cookie,
      authorization,
      device_id: deviceId,
      kyc: { status: "verified", email }
    }
  };
  const onBalanceCalls = [];
  const world = createExtendedWorld({
    observeOptions: {
      onBalance: (payload) => onBalanceCalls.push(payload)
    },
    respondWith: (input, init) => {
      const url = requestUrl(input);
      const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === BET_URL) return Promise.resolve(jsonResponse(betPayload));
      if (method === "GET" && url === CONFIG_URL) return Promise.resolve(jsonResponse(configPayload));
      return Promise.resolve(jsonResponse(userPayload));
    }
  });
  await world.win.fetch(BET_URL, { method: "POST" });
  await world.win.fetch(CONFIG_URL);
  await world.win.fetch(USER_URL, { method: "GET" });
  await world.win.fetch(USER_URL + "?extended=0", { method: "GET" });
  await world.win.fetch(METADATA_URL, { method: "GET" });
  await world.win.fetch(USER_URL, { method: "POST" });
  await flush();

  assert.equal(onBalanceCalls.length, 0);
  assert.equal(world.events.drops.length, 1);
  assert.equal(world.events.configs.length, 1);
  assert.equal(world.events.gaps, 0);
  assert.deepEqual(Object.keys(world.events.drops[0]).sort(), EXTENDED_DROP_KEYS);
  assert.equal(world.events.drops[0].cur, "ETH");
  assert.equal(world.events.drops[0].payout, null);
  assert.equal(world.events.drops[0].mult, null);
  assert.equal(world.events.drops[0].balAfter, 2);
  assert.equal(world.events.drops[0].verifiedMoney, false);
  assert.deepEqual(Object.keys(world.events.configs[0]).sort(), ["payoutTables", "probabilities"]);
  assert.deepEqual(world.events.configs[0].probabilities, {
    "8": { low: prob9, medium: prob9, high: prob9 }
  });

  const serialized = JSON.stringify({
    drops: world.events.drops,
    configs: world.events.configs
  });
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `leaked value ${secret}`);
  }
  const sensitiveKeys = [
    "client_seed", "server_seed", "security_token", "username", "email",
    "session_id", "cookie", "authorization", "user_id", "device_id", "kyc",
    "amount_coins", "win_amount", "balance", "paid", "profit"
  ];
  for (const key of sensitiveKeys) {
    assert.equal(serialized.includes(key), false, `leaked key ${key}`);
  }
});

test("extended passive GET config projection is sanitized and route-restricted", async () => {
  const CONFIG_URL = "https://duel.com/api/v2/games/plinko/config";
  const arr9 = [1, 2, 3, 4, 5, 4, 3, 2, 1];
  const arr17 = Array.from({ length: 17 }, (_, i) => i);
  const prob9 = [0.1, 0.1, 0.1, 0.1, 0.2, 0.1, 0.1, 0.1, 0.1];
  const prob17 = Array.from({ length: 17 }, () => 0.05);
  const configPayload = {
    success: true,
    data: {
      payout_tables: {
        "8": { low: arr9.map(String), medium: arr9, high: arr9, extra: arr9 },
        "9": { low: [1, 2] },
        "16": {
          low: arr17.map(String),
          medium: arr17.slice(0, -1).concat(-1),
          high: arr17
        },
        "7": { low: [1, 2, 3, 4, 5, 6, 7, 8] }
      },
      probabilities: {
        "8": { low: prob9, medium: prob9, high: prob9, note: "SECRET_NOTE" },
        "16": { low: prob17, high: prob17 },
        bad: [true]
      },
      username: "hidden",
      client_seed: "seed"
    }
  };
  const responder = (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
    if (method === "GET" && url === CONFIG_URL) {
      return Promise.resolve(jsonResponse(configPayload));
    }
    if (method === "POST" && url === BET_URL) {
      return Promise.resolve(jsonResponse({
        success: true,
        data: { final_slot: 1, rows: 8, risk_level: 1 }
      }));
    }
    return Promise.resolve(jsonResponse({
      success: true,
      data: { balances: [{ currency: "SOL", balance: 9 }] }
    }));
  };
  const world = createExtendedWorld({ respondWith: responder });
  let headerReads = 0;
  await world.win.fetch(CONFIG_URL);
  await world.win.fetch(CONFIG_URL, {
    method: "get",
    get headers() {
      headerReads += 1;
      return { Authorization: "Bearer nope" };
    }
  });
  const xhrConfig = new world.XHR();
  xhrConfig.open("GET", CONFIG_URL);
  xhrConfig.send();
  completeXhr(xhrConfig, { status: 200, responseType: "json", response: configPayload });
  const xhrConfigText = new world.XHR();
  xhrConfigText.open("GET", CONFIG_URL);
  xhrConfigText.send();
  completeXhr(xhrConfigText, {
    status: 200,
    responseType: "text",
    responseText: JSON.stringify(configPayload)
  });
  await flush();

  assert.equal(headerReads, 0);
  assert.equal(world.events.configs.length, 4);
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, 0);
  const config = world.events.configs[0];
  assert.deepEqual(Object.keys(config).sort(), ["payoutTables", "probabilities"]);
  assert.deepEqual(Object.keys(config.payoutTables).sort(), ["16", "8"]);
  assert.deepEqual(config.payoutTables["8"].low, arr9);
  assert.deepEqual(config.payoutTables["8"].medium, arr9);
  assert.deepEqual(config.payoutTables["8"].high, arr9);
  assert.deepEqual(config.payoutTables["16"].low, arr17);
  assert.deepEqual(config.payoutTables["16"].high, arr17);
  assert.equal(Object.hasOwn(config.payoutTables["16"], "medium"), false);
  assert.equal(Object.hasOwn(config.payoutTables["8"], "extra"), false);
  assert.deepEqual(Object.keys(config.probabilities).sort(), ["16", "8"]);
  assert.deepEqual(config.probabilities["8"], { low: prob9, medium: prob9, high: prob9 });
  assert.deepEqual(config.probabilities["16"], { low: prob17, high: prob17 });

  const badUrls = [
    CONFIG_URL + "?x=1",
    CONFIG_URL + "#",
    "https://evil.com/api/v2/games/plinko/config",
    "https://sub.duel.com/api/v2/games/plinko/config",
    "http://duel.com/api/v2/games/plinko/config",
    "https://user:pass@duel.com/api/v2/games/plinko/config",
    "https://duel.com/api/v2/user",
    "https://duel.com/api/v2/user?extended=0",
    "https://duel.com/api/v2/metadata",
    "https://duel.com/api/v2/games/plinko/bet"
  ];
  for (const url of badUrls) {
    await world.win.fetch(url, { method: "GET" });
  }
  await world.win.fetch(CONFIG_URL, { method: "POST" });
  await flush();
  assert.equal(world.events.configs.length, 4);

  const xhrEvil = new world.XHR();
  xhrEvil.open("GET", "https://evil.com/api/v2/games/plinko/config");
  xhrEvil.send();
  completeXhr(xhrEvil, { status: 200, responseType: "json", response: configPayload });
  const xhrStatus = new world.XHR();
  xhrStatus.open("GET", CONFIG_URL);
  xhrStatus.send();
  completeXhr(xhrStatus, { status: 500, responseType: "json", response: configPayload });
  const xhrRedirect = new world.XHR();
  xhrRedirect.open("GET", CONFIG_URL);
  xhrRedirect.send();
  xhrRedirect.responseURL = "https://evil.com/api/v2/games/plinko/config";
  completeXhr(xhrRedirect, { status: 200, responseType: "json", response: configPayload });
  await flush();
  assert.equal(world.events.configs.length, 4);

  let cloneReads = 0;
  world.setResponder(() => Promise.resolve({
    status: 200,
    redirected: true,
    url: CONFIG_URL,
    clone() { cloneReads += 1; throw new Error("must not read"); }
  }));
  await world.win.fetch(CONFIG_URL, { method: "GET" });
  let wrongUrlReads = 0;
  world.setResponder(() => Promise.resolve({
    status: 200,
    url: "https://duel.com/api/v2/games/plinko/bet",
    clone() { wrongUrlReads += 1; throw new Error("must not read"); }
  }));
  await world.win.fetch(CONFIG_URL, { method: "GET" });
  world.setResponder(() => Promise.resolve(jsonResponse({
    success: false,
    data: configPayload.data
  })));
  await world.win.fetch(CONFIG_URL, { method: "GET" });
  await flush();
  assert.equal(cloneReads, 0);
  assert.equal(wrongUrlReads, 0);
  assert.equal(world.events.configs.length, 4);
  assert.equal(world.events.gaps, 0);

  const offRoute = createExtendedWorld({
    href: "https://www.duel.com/dice",
    respondWith: responder
  });
  await offRoute.win.fetch(CONFIG_URL, { method: "GET" });
  await flush();
  assert.equal(offRoute.events.configs.length, 0);
  offRoute.stop();

  const throwing = createExtendedWorld({
    observeOptions: {
      onConfig: () => { throw new Error("observer callback"); }
    },
    respondWith: responder
  });
  const result = await throwing.win.fetch(CONFIG_URL, { method: "GET" });
  assert.equal(result.status, 200);
  await flush();
  assert.equal(throwing.stop.getStats().connected, true);
  throwing.stop();
  world.stop();
});

test("extended mode preserves ordering, contexts, discardPending, and connected state", async () => {
  let nextCtx = 0;
  const contextRefs = [];
  const makeContext = () => {
    const value = { n: ++nextCtx };
    contextRefs.push(value);
    return value;
  };
  let throwContext = false;
  const world = createExtendedWorld({
    observeOptions: {
      getContext: () => {
        if (throwContext) throw new Error("context failed");
        return makeContext();
      }
    }
  });
  const betPayload = (id, slot, rows = 12, risk = 2) => ({
    success: true,
    data: {
      final_slot: slot,
      rows,
      risk_level: risk,
      id,
      amount_currency: "0.1",
      amount_won: "0.2",
      currency: "SOL"
    }
  });

  // Request A starts first but response B finishes first: B emits first with B's context.
  const slowResponseA = deferred();
  let concurrentIndex = 0;
  world.setResponder(() => {
    concurrentIndex += 1;
    if (concurrentIndex === 1) return slowResponseA.promise;
    return Promise.resolve(jsonResponse(betPayload("resp-B", 5)));
  });
  const fetchA = world.win.fetch(BET_URL, { method: "POST" });
  const fetchB = world.win.fetch(BET_URL, { method: "POST" });
  await fetchB;
  await flush();
  assert.deepEqual(world.events.drops.map((drop) => drop.roundId), ["resp-B"]);
  slowResponseA.resolve(jsonResponse(betPayload("resp-A", 4)));
  await fetchA;
  await flush();
  assert.deepEqual(world.events.drops.map((drop) => drop.roundId), ["resp-B", "resp-A"]);
  assert.equal(world.events.dropContexts[0], contextRefs[1]);
  assert.equal(world.events.dropContexts[1], contextRefs[0]);

  // A slow decode holds later fetch/XHR completions in response-completion order.
  const slowDecode = deferred();
  const firstResponse = deferred();
  let decodeIndex = 0;
  world.setResponder(() => {
    decodeIndex += 1;
    if (decodeIndex === 1) return firstResponse.promise;
    return Promise.resolve(jsonResponse(betPayload("decode-E", 7)));
  });
  const fetchD = world.win.fetch(BET_URL, { method: "POST" });
  firstResponse.resolve({
    status: 200,
    clone() { return { json: () => slowDecode.promise }; }
  });
  await fetchD;
  await flush();
  await world.win.fetch(BET_URL, { method: "POST" });
  const xhrF = new world.XHR();
  xhrF.open("POST", BET_URL);
  xhrF.send();
  completeXhr(xhrF, {
    status: 200,
    responseType: "json",
    response: betPayload("decode-F", 8, 12, 3)
  });
  await flush();
  assert.equal(world.events.drops.length, 2);
  assert.equal(world.stop.getStats().pendingCount, 3);
  slowDecode.resolve(betPayload("decode-D", 6));
  await flush();
  assert.deepEqual(
    world.events.drops.slice(2).map((drop) => drop.roundId),
    ["decode-D", "decode-E", "decode-F"]
  );
  assert.equal(world.events.dropContexts[2], contextRefs[2]);
  assert.equal(world.events.dropContexts[3], contextRefs[3]);
  assert.equal(world.events.dropContexts[4], contextRefs[4]);
  assert.equal(world.stop.getStats().pendingCount, 0);

  // Stalled clone produces a gap whose second callback argument is its request context.
  const stalled = deferred();
  let expire;
  world.win.setTimeout = (fn) => { expire = fn; };
  world.setResponder(() => Promise.resolve({
    status: 200,
    clone() { return { json: () => stalled.promise }; }
  }));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(world.stop.getStats().pendingCount, 1);
  expire();
  stalled.resolve(betPayload("late-stalled", 1));
  await flush();
  assert.equal(world.events.gaps, 1);
  assert.equal(world.events.gapContexts[0], contextRefs[5]);
  assert.equal(world.events.drops.length, 5);

  // getContext throwing never propagates and yields an undefined context.
  throwContext = true;
  world.setResponder(() => Promise.resolve(jsonResponse(betPayload("ctx-throw", 2))));
  const thrown = await world.win.fetch(BET_URL, { method: "POST" });
  assert.equal(thrown.status, 200);
  await flush();
  throwContext = false;
  assert.equal(world.events.drops[world.events.drops.length - 1].roundId, "ctx-throw");
  assert.equal(world.events.dropContexts[world.events.dropContexts.length - 1], undefined);

  // discardPending drops in-flight work across board/page reset boundaries.
  const staleDecode = deferred();
  const staleResponse = deferred();
  world.setResponder(() => staleResponse.promise);
  const staleFetch = world.win.fetch(BET_URL, { method: "POST" });
  staleResponse.resolve({
    status: 200,
    clone() { return { json: () => staleDecode.promise }; }
  });
  await staleFetch;
  await flush();
  assert.equal(world.stop.getStats().pendingCount, 1);
  const staleXhr = new world.XHR();
  staleXhr.open("POST", BET_URL);
  staleXhr.send();
  world.stop.discardPending();
  assert.equal(world.stop.getStats().pendingCount, 0);
  world.setHref("https://duel.com/dice");
  staleDecode.resolve(betPayload("stale-fetch", 1));
  completeXhr(staleXhr, {
    status: 200,
    responseType: "json",
    response: betPayload("stale-xhr", 2)
  });
  await flush();
  assert.equal(world.events.drops.some((drop) =>
    drop.roundId === "stale-fetch" || drop.roundId === "stale-xhr"), false);
  world.setHref("https://duel.com/plinko/");
  world.setResponder(() => Promise.resolve(jsonResponse(betPayload("after-reset", 3))));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(world.events.drops[world.events.drops.length - 1].roundId, "after-reset");
  assert.equal(world.events.gaps, 1);

  // connected is true iff installed wrappers remain intact while active.
  assert.equal(world.stop.getStats().connected, true);
  const wrappedFetch = world.win.fetch;
  const wrappedOpen = world.XHR.prototype.open;
  const wrappedSend = world.XHR.prototype.send;
  world.win.fetch = function tamperedFetch() {};
  assert.equal(world.stop.getStats().connected, false);
  world.win.fetch = wrappedFetch;
  assert.equal(world.stop.getStats().connected, true);
  world.XHR.prototype.open = function tamperedOpen() {};
  assert.equal(world.stop.getStats().connected, false);
  world.XHR.prototype.open = wrappedOpen;
  assert.equal(world.stop.getStats().connected, true);
  world.XHR.prototype.send = function tamperedSend() {};
  assert.equal(world.stop.getStats().connected, false);
  world.XHR.prototype.send = wrappedSend;
  assert.equal(world.stop.getStats().connected, true);
  const OriginalXHR = world.win.XMLHttpRequest;
  world.win.XMLHttpRequest = makeXHRClass();
  assert.equal(world.stop.getStats().connected, false);
  world.win.XMLHttpRequest = OriginalXHR;
  assert.equal(world.stop.getStats().connected, true);
  world.stop();
  assert.equal(world.stop.getStats().connected, false);
  assert.equal(world.stop.getStats().active, false);
});

test("extended mode bounds pending queues and hardens endpoints", async () => {
  const world = createExtendedWorld();
  const deferreds = [];
  world.setResponder(() => {
    const d = deferred();
    deferreds.push(d);
    return Promise.resolve({
      status: 200,
      clone() { return { json: () => d.promise }; }
    });
  });
  const fetches = [];
  for (let i = 0; i < 513; i++) {
    fetches.push(world.win.fetch(BET_URL, { method: "POST" }));
  }
  await Promise.all(fetches);
  await flush();
  assert.equal(world.stop.getStats().pendingCount, 512);
  assert.equal(world.events.gaps, 1);
  assert.equal(world.events.drops.length, 0);
  for (let i = 0; i < 513; i++) {
    deferreds[i].resolve({
      success: true,
      data: {
        final_slot: 4, rows: 12, risk_level: 2, id: "queue-" + i,
        amount_currency: "1", amount_won: "2", currency: "SOL"
      }
    });
  }
  await flush();
  assert.equal(world.events.drops.length, 512);
  assert.equal(world.events.gaps, 1);
  assert.equal(world.stop.getStats().pendingCount, 0);
  assert.equal(world.events.drops[0].roundId, "queue-1");
  assert.equal(world.events.drops[511].roundId, "queue-512");
  world.stop();

  // Endpoint safety: malformed URLs, empty/encoded query-hash delimiters,
  // credentials, and bad response URLs are rejected before cloning/reading.
  const safe = createExtendedWorld();
  let dropsReads = 0;
  safe.setResponder((input) => {
    const url = requestUrl(input);
    if (url && url.indexOf("[bad") !== -1) {
      return Promise.resolve({
        status: 200,
        url,
        clone() { dropsReads += 1; return { json: () => Promise.resolve({}) }; }
      });
    }
    return Promise.resolve(jsonResponse({
      success: true,
      data: { final_slot: 1, rows: 12, risk_level: 2 }
    }));
  });
  const invalidPosts = [
    "http://[bad",
    BET_URL + "?",
    BET_URL + "#",
    BET_URL + "?x=1",
    BET_URL + "#x",
    "https://user:pass@duel.com/api/v2/games/plinko/bet",
    "https://duel.com:8443/api/v2/games/plinko/bet",
    "https://duel.com/api/v2/games/plinko/bet/",
    "https://duel.com/api/v2/games/plinko/config"
  ];
  for (const url of invalidPosts) {
    await safe.win.fetch(url, { method: "POST" });
  }
  for (const url of [
    "https://duel.com/api/v2/games/plinko/config?",
    "https://duel.com/api/v2/games/plinko/config#",
    "https://user:pass@duel.com/api/v2/games/plinko/config",
    "http://[bad"
  ]) {
    await safe.win.fetch(url, { method: "GET" });
  }
  await flush();
  assert.equal(safe.events.drops.length, 0);
  assert.equal(safe.events.configs.length, 0);
  assert.equal(safe.events.gaps, 0);

  safe.setResponder(() => Promise.resolve({
    status: 200,
    url: "https://[bad",
    clone() { dropsReads += 1; throw new Error("must not read"); }
  }));
  await safe.win.fetch(BET_URL, { method: "POST" });
  await safe.win.fetch("https://duel.com/api/v2/games/plinko/config", { method: "GET" });
  const badXhr = new safe.XHR();
  badXhr.open("POST", BET_URL);
  badXhr.send();
  badXhr.responseURL = "https://[bad";
  let textReads = 0;
  Object.defineProperty(badXhr, "responseText", {
    configurable: true,
    get() { textReads += 1; throw new Error("must not read"); }
  });
  completeXhr(badXhr, { status: 200 });
  await flush();
  assert.equal(dropsReads, 0);
  assert.equal(textReads, 0);
  assert.equal(safe.events.drops.length, 0);
  assert.equal(safe.events.configs.length, 0);
  assert.equal(safe.events.gaps, 0);
  safe.stop();
});

test("default mode ignores extended options and preserves exact drop projection", async () => {
  const XHR = makeXHRClass();
  const originalFetch = function (input, init) {
    return Promise.resolve(jsonResponse({
      success: true,
      data: {
        final_slot: 5, rows: 12, risk_level: 2, id: "same-id",
        amount_currency: "1", amount_won: "2", currency: "SOL",
        balance_after: "3", username: "SECRET", email: "SECRET@example.com"
      }
    }));
  };
  const win = { URL, location: { href: "https://www.duel.com/plinko" } };
  win.fetch = originalFetch;
  win.XMLHttpRequest = XHR;
  const context = vm.createContext({ window: win, URL });
  const observePlinko = vm.runInContext(SOURCE + "\n;observePlinko;", context);
  const drops = [];
  let gaps = 0;
  let contextCalls = 0;
  let configCalls = 0;
  const stop = observePlinko(
    (drop) => drops.push({ ...drop }),
    () => { gaps += 1; },
    undefined,
    {
      extended: false,
      getContext: () => { contextCalls += 1; return { id: 1 }; },
      onConfig: () => { configCalls += 1; },
      onDuplicate: () => { throw new Error("must not run"); },
      storeDedup: true
    }
  );
  await win.fetch(BET_URL, { method: "POST" });
  await win.fetch(BET_URL, { method: "POST" });
  await win.fetch("https://duel.com/api/v2/games/plinko/config");
  await flush();
  assert.equal(gaps, 0);
  assert.equal(contextCalls, 0);
  assert.equal(configCalls, 0);
  assert.equal(drops.length, 2);
  for (const drop of drops) {
    assert.deepEqual(Object.keys(drop).sort(), ["risk", "rows", "slot"]);
    assert.deepEqual(drop, { slot: 5, rows: 12, risk: "medium" });
  }
  const stats = plainClone(stop.getStats());
  assert.equal(stats.connected, true);
  assert.equal(stats.active, true);
  assert.equal(stats.emittedDrops, 2);
  stop();
  const after = plainClone(stop.getStats());
  assert.equal(after.connected, false);
  assert.equal(after.active, false);
});

test("extended mode preserves or rejects raw JSON numeric precision", async () => {
  const rawExact = '{"success":true,"data":{"id":"raw-exact","rows":12,"risk_level":2,"final_slot":6,"amount_currency":1.000000000000000001,"amount_won":"1","currency":109}}';
  const rawTooPrecise = '{"success":true,"data":{"id":"raw-too-precise","rows":12,"risk_level":2,"final_slot":7,"amount_currency":1.0000000000000000001,"amount_won":"1","currency":109}}';
  const rawRoundtrip = '{"success":true,"data":{"id":"raw-roundtrip","rows":12,"risk_level":2,"final_slot":8,"amount_currency":0.1,"amount_won":0.3,"profit":0.2,"currency":109}}';
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(new Response(rawExact, { status: 200 }))
  });
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  let drop = world.events.drops[0];
  assert.equal(drop.stake, "1.000000000000000001");
  assert.equal(drop.payout, 1);
  assert.equal(drop.slot, 6);
  assert.equal(drop.verifiedMoney, true);

  world.setResponder(() => Promise.resolve(new Response(rawTooPrecise, { status: 200 })));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  drop = world.events.drops[1];
  assert.equal(drop.stake, null);
  assert.equal(drop.payout, 1);
  assert.equal(drop.slot, 7);
  assert.equal(drop.verifiedMoney, false);

  world.setResponder(() => Promise.resolve(new Response(rawRoundtrip, { status: 200 })));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  drop = world.events.drops[2];
  assert.equal(drop.stake, 0.1);
  assert.equal(drop.payout, 0.3);
  assert.equal(drop.verifiedMoney, true);

  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "text",
    responseText: '{"success":true,"data":{"id":"xhr-raw","rows":12,"risk_level":2,"final_slot":9,"amount_currency":1.000000000000000001,"amount_won":"1","currency":109}}'
  });
  await flush();
  drop = world.events.drops[3];
  assert.equal(drop.stake, "1.000000000000000001");
  assert.equal(drop.payout, 1);
  assert.equal(drop.slot, 9);
  assert.equal(drop.verifiedMoney, true);
  assert.equal(world.events.gaps, 0);
  world.stop();
});

test("extended mode handles 100 simultaneous promise completions", async () => {
  const world = createExtendedWorld({
    respondWith: (_input, _init, count) => Promise.resolve(jsonResponse({
      success: true,
      data: {
        id: "batch-" + count,
        rows: 16,
        risk_level: 2,
        final_slot: count % 17,
        amount_currency: "1",
        amount_won: "2",
        currency: 109
      }
    }))
  });
  const promises = [];
  for (let i = 0; i < 100; i++) {
    promises.push(world.win.fetch(BET_URL, { method: "POST" }));
  }
  await Promise.all(promises);
  await flush();
  assert.equal(world.events.drops.length, 100);
  assert.equal(world.events.gaps, 0);
  assert.equal(world.events.duplicates.length, 0);
  assert.equal(world.stop.getStats().pendingCount, 0);
  assert.equal(new Set(world.events.drops.map((drop) => drop.roundId)).size, 100);
  assert.ok(world.events.drops.every((drop) =>
    drop.verifiedMoney === true && drop.cur === "SOL"));
  world.stop();
});

test("extended mode overflow preserves already-ready responses", async () => {
  const world = createExtendedWorld();
  const slowHead = deferred();
  let callCount = 0;
  world.setResponder(() => {
    callCount += 1;
    if (callCount === 1) {
      return Promise.resolve({
        status: 200,
        clone() { return { json: () => slowHead.promise }; }
      });
    }
    return Promise.resolve(jsonResponse({
      success: true,
      data: {
        id: "ready-" + callCount,
        rows: 12,
        risk_level: 2,
        final_slot: 3,
        amount_currency: "1",
        amount_won: "2",
        currency: "SOL"
      }
    }));
  });
  const requests = [];
  for (let i = 0; i < 512; i++) {
    requests.push(world.win.fetch(BET_URL, { method: "POST" }));
  }
  await Promise.all(requests);
  await flush();
  assert.equal(world.stop.getStats().pendingCount, 512);
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, 0);

  const extra = world.win.fetch(BET_URL, { method: "POST" });
  await extra;
  await flush();
  assert.equal(world.events.gaps, 1);
  assert.equal(world.events.drops.length, 512);
  assert.equal(world.stop.getStats().pendingCount, 0);
  assert.equal(world.events.drops[0].roundId, "ready-2");
  assert.equal(world.events.drops[511].roundId, "ready-513");

  slowHead.resolve({
    success: true,
    data: {
      final_slot: 1, rows: 12, risk_level: 2, id: "slow-head",
      amount_currency: "1", amount_won: "2", currency: "SOL"
    }
  });
  await flush();
  assert.equal(world.events.drops.length, 512);
  assert.equal(world.events.gaps, 1);
  assert.equal(world.events.drops.some((drop) => drop.roundId === "slow-head"), false);
  world.stop();
});

test("extended mode rejects duplicate raw JSON keys and invalid or conflicting ids as gaps", async () => {
  const rawDuplicate = '{"success":true,"data":{"final_slot":6,"rows":12,"risk_level":2,"id":"dup","id":"dup-2","amount_currency":"1","amount_won":"2","currency":109}}';
  const world = createExtendedWorld({
    respondWith: () => Promise.resolve(new Response(rawDuplicate, { status: 200 }))
  });
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, 1);

  const xhr = new world.XHR();
  xhr.open("POST", BET_URL);
  xhr.send();
  completeXhr(xhr, {
    status: 200,
    responseType: "text",
    responseText: rawDuplicate
  });
  await flush();
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, 2);

  const badIds = [
    { id: "bad id!" },
    { id: 1.5 },
    { id: { value: 1 } },
    { id: "left", round: { id: "right" } },
    { id: "left", round_id: "right" }
  ];
  for (const idFields of badIds) {
    world.setResponder(() => Promise.resolve(jsonResponse({
      success: true,
      data: {
        final_slot: 4, rows: 12, risk_level: 2,
        amount_currency: "1", amount_won: "2", currency: "SOL",
        ...idFields
      }
    })));
    await world.win.fetch(BET_URL, { method: "POST" });
  }
  await flush();
  assert.equal(world.events.drops.length, 0);
  assert.equal(world.events.gaps, 2 + badIds.length);

  world.setResponder(() => Promise.resolve(jsonResponse({
    success: true,
    data: {
      final_slot: 4, rows: 12, risk_level: 2, id: "valid-id",
      amount_currency: "1", amount_won: "2", currency: "SOL"
    }
  })));
  await world.win.fetch(BET_URL, { method: "POST" });
  await flush();
  assert.equal(world.events.drops.length, 1);
  assert.equal(world.events.drops[0].roundId, "valid-id");
  assert.equal(world.events.gaps, 2 + badIds.length);
  world.stop();
});
