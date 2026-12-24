/* One Windows process owns this profile. Every group of changes has one revision
   in both the recovery file and IndexedDB, including the initial import. */
const NapolesStore = (() => {
  const keys = {
    stock: "tienda_napoles_inventory_v1", sales: "tienda_napoles_invoices_v1",
    movements: "tienda_napoles_inventory_movements_v1", core: "local:catalog",
    accounts: "local:accounts", installed: "local:import", business: "local:brand", shift: ""
  };
  const collections = new Map([
    [keys.sales, "id"], [keys.movements, "movementId"], [keys.accounts, "id"], [keys.stock, null]
  ]);
  const revisionKey = "!revision";
  const records = new Map(), values = new Map(), requests = new Map();
  let database, revision = 0, sequence = 0, readyPromise, writeTail = Promise.resolve();
  let failure = null;
  const bridge = window.chrome?.webview;
  window.NapolesNative = Object.freeze({
    open: () => native("drawerStatus").then(status => status?.settings
      ? native("drawerOpen", status.settings)
      : Promise.reject(new Error("Configura la impresora de la caja en el equipo.")))
  });
  bridge?.addEventListener("message", event => {
    const job = requests.get(event.data.id);
    if (!job) return;
    requests.delete(event.data.id);
    if (event.data.error) job.reject(new Error(event.data.error));
    else job.resolve(event.data.result);
  });
  function native(action, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!bridge) { reject(new Error("Abre Tienda Nápoles Local desde el menú Inicio de Windows.")); return; }
      const id = ++sequence;
      requests.set(id, {resolve, reject});
      try { bridge.postMessage({id, action, payload}); }
      catch (error) { requests.delete(id); reject(error); }
    });
  }
  function open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("napoles-windows-pos", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("records");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Cierra la otra ventana de Nápoles Local."));
    });
  }
  function readRecords() {
    return new Promise((resolve, reject) => {
      const tx = database.transaction("records");
      const cursor = tx.objectStore("records").openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (row) { records.set(row.key, row.value); row.continue(); }
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }
  function applyIndexed(changes, next, reset = false) {
    return new Promise((resolve, reject) => {
      const tx = database.transaction("records", "readwrite", {durability:"strict"});
      const store = tx.objectStore("records");
      if (reset) store.clear();
      for (const [key, raw] of changes) {
        if (raw === null) store.delete(key);
        else store.put(raw, key);
      }
      store.put(next, revisionKey);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("IndexedDB rechazó el guardado."));
    });
  }
  function rebuild() {
    for (const [key, field] of collections) values.set(key, field ? [] : {});
    for (const [key, raw] of records) {
      if (key === revisionKey) continue;
      const split = key.indexOf("|");
      if (split < 0) { values.set(key, JSON.parse(raw)); continue; }
      const group = key.slice(0, split), id = key.slice(split + 1);
      if (!collections.has(group)) throw new Error("La copia pertenece a otra versión.");
      const value = JSON.parse(raw);
      if (collections.get(group)) values.get(group).push(value);
      else values.get(group)[id] = value;
    }
  }
  function ready() {
    if (!readyPromise) readyPromise = (async () => {
      database = await open();
      await readRecords();
      revision = Number(records.get(revisionKey) || 0);
      const disk = await native("backupStatus");
      if (!disk.revision && revision) {
        await native("backupCommit", {expected:0, next:revision, changes:[...records].filter(([key]) => key !== revisionKey)});
      } else if (disk.revision < revision) {
        throw new Error("La copia de Windows no coincide con IndexedDB. Se conservaron ambas copias para recuperarlas.");
      } else if (disk.revision !== revision) {
        const saved = await native("backupRead");
        await applyIndexed(saved.changes, saved.revision, true);
        records.clear();
        for (const [key, raw] of saved.changes) records.set(key, raw);
        revision = saved.revision;
      }
      rebuild();
      void navigator.storage?.persist?.().catch(() => {});
    })();
    return readyPromise;
  }
  function write(entries) {
    const snapshots = [...entries].map(([k, v]) => [k, structuredClone(v)]);
    const job = writeTail.then(async () => {
      await ready();
      if (failure) throw failure;
      const changes = new Map();
      const set = (key, raw) => { if (records.get(key) !== raw) changes.set(key, raw); };
      for (const [key, value] of snapshots) {
        if (!collections.has(key)) { set(key, JSON.stringify(value)); continue; }
        const field = collections.get(key), own = new Set(), prefix = key + "|";
        const rows = field ? value.map(row => [row[field], row]) : Object.entries(value);
        for (const [id, row] of rows) {
          if (!id || own.has(prefix + id)) throw new Error("Registro duplicado o sin identificador en " + key);
          own.add(prefix + id);
          set(prefix + id, JSON.stringify(row));
        }
        for (const stored of records.keys()) if (stored.startsWith(prefix) && !own.has(stored)) changes.set(stored, null);
      }
      if (changes.size) {
        const next = revision + 1, batch = [...changes];
        await native("backupCommit", {expected:revision, next, changes:batch});
        await applyIndexed(batch, next);
        for (const [key, raw] of batch) { if (raw === null) records.delete(key); else records.set(key, raw); }
        revision = next;
      }
      for (const [key, value] of snapshots) values.set(key, value);
      return true;
    });
    writeTail = job.catch(error => {
      if (!failure) { failure = error; window.dispatchEvent(new CustomEvent("napoles-storage-error", {detail:error.message})); }
    });
    return job;
  }
  return {keys, ready, write, native, get:(key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    has:key => values.has(key), flush:async () => { await writeTail; if (failure) throw failure; }};
})();
