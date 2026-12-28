const CONFIG = {"pyodide": "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/", "bundle": "coulomb-784b74f3f606.zip", "every": 5, "apps": ["social", "chat", "gallery"], "pins": {"pyodide.js": "sha256-tMsjpTq6GcIhZZuftAovGCgdaFaR3AZkf7Cv0Ggbr5g=", "pyodide.asm.js": "sha256-a0yQ3ltxcoc/BPIYhNDp0idOMF/jIRZVj+Pk++NhjVE=", "pyodide.asm.wasm": "sha256-pQ3RhD+AWgt8RbYQN+4Neybf6F7+DhjvlaNK0k5AH18=", "python_stdlib.zip": "sha256-FmEVNHJuXYrCvY+SZBCy3LjW9JqiSRNGNTO0V6IRXBY=", "pyodide-lock.json": "sha256-nEW5FgAadQ9BAvwodJTz6rIVkJx1NcYmog24D9YzPiw="}};
// Loading Pyodide (before a worker's own code; CONFIG first). With
// CONFIG.pins ({file: "sha256-..."}, for the release at CONFIG.pyodide),
// every file of it is checked: its core files against the pins, its
// packages against its lockfile (pinned itself: Pyodide passes each
// package's hash as the fetch's integrity), and anything else under
// CONFIG.pyodide is refused. Without pins (an operator's own copy), as is.
"use strict";

async function loadPinnedPyodide() {
  const base = CONFIG.pyodide, pins = CONFIG.pins;
  if (!pins) {
    importScripts(base + "pyodide.js");
    return loadPyodide({indexURL: base});
  }
  const raw = self.fetch.bind(self);
  self.fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url || String(input), self.location.href).href;
    if (!url.startsWith(base)) return raw(input, init);
    const want = pins[url.slice(base.length).split(/[?#]/)[0]];
    if (!want && !(init && init.integrity)) return Promise.reject(new Error("not a pinned file: " + url));
    return raw(input, want ? {...init, integrity: want} : init);
  };
  const script = async (file) => {
    const r = await self.fetch(base + file);
    if (!r.ok) throw new Error(file + ": HTTP " + r.status);
    return URL.createObjectURL(new Blob([await r.arrayBuffer()], {type: "text/javascript"}));
  };
  const [main, asm] = await Promise.all([script("pyodide.js"), script("pyodide.asm.js")]);
  const load = self.importScripts.bind(self);
  self.importScripts = (...urls) => load(...urls.map((u) => {
    if (u === base + "pyodide.asm.js") return asm;
    if (String(u).startsWith(base)) throw new Error("not a pinned file: " + u);
    return u;
  }));
  load(main);
  return loadPyodide({indexURL: base});
}

// The static app's device (design C.L.8): Pyodide and our Python in a
// SharedWorker shared by the app's tabs (a plain worker where there's none,
// one tab at a time, by a lock), answering the pages: {id, method, args} in,
// {id, ok} or {id, error} out. Every CONFIG.every seconds it does its
// background work (fetch what's new, publish what's pending).
// CONFIG (where Pyodide and our Python are) comes first.
"use strict";

const ports = new Set();
let py = null;
self.coulombStep = (s) => {  // (what a long request is doing, from the Python: to every page)
  const step = JSON.parse(s);
  for (const p of ports) p.postMessage({step});
};
const held = new Promise((done) => {  // (one device: never two workers on the same storage)
  if (!self.navigator || !navigator.locks) return done(true);
  navigator.locks.request("coulomb-device", {ifAvailable: true}, (lock) => {
    done(!!lock);
    return lock ? new Promise(() => {}) : null;  // (kept while this worker lives)
  });
});
const ready = (async () => {
  if (!await held) throw new Error("Coulomb is open in another tab.");
  const p = await loadPinnedPyodide();
  await p.loadPackage(["sqlite3", "hashlib", "pynacl", "cryptography"]);
  const zip = await (await fetch(CONFIG.bundle)).arrayBuffer();
  p.unpackArchive(zip, "zip", {extractDir: "/lib/coulomb-web"});
  p.runPython("import sys; sys.path.insert(0, '/lib/coulomb-web')");
  py = p.pyimport("coulomb_app.static_worker");
  await py.start(JSON.stringify(CONFIG.apps || null), new URL(".", self.location.href).href, CONFIG.bundle);
})();

let queue = Promise.resolve();  // (one call at a time: the device isn't shared between calls)
function call(method, args) {
  const run = queue.then(async () => {
    await ready;
    return JSON.parse(await py[method](...(args || [])));
  });
  queue = run.catch(() => {});
  return run;
}

setInterval(() => {
  if (py) call("tick").then((r) => {
    if (r.synced || r.wrote) for (const p of ports) p.postMessage({event: "ticked", detail: r});
  }).catch(() => {});
}, CONFIG.every * 1000);

function attach(port) {
  ports.add(port);
  port.onmessage = async (m) => {
    const {id, method, args} = m.data || {};
    if (method === "bye") { ports.delete(port); return; }
    if (method === "close") {  // (the app reloaded: once what's under way is done, every tab reloads)
      await queue;
      for (const p of ports) if (p !== port) p.postMessage({event: "reload"});
      port.postMessage({id, ok: null});
      self.close();
      return;
    }
    let out;
    try { out = {ok: await call(method, args)}; } catch (err) { out = {error: String(err.message || err)}; }
    port.postMessage({id, ...out});
  };
  if (port.start) port.start();
}
if (typeof SharedWorkerGlobalScope !== "undefined" && self instanceof SharedWorkerGlobalScope) {
  onconnect = (e) => attach(e.ports[0]);
} else {
  attach(self);
}
