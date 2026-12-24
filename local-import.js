/* The online sources are read only during the first, authenticated installation. */
const NapolesImport = (() => {
  const list = (value, label) => {
    if (!Array.isArray(value)) throw new Error("La fuente no entregó " + label + " completos.");
    return value;
  };
  function invoice(row) {
    return {id:row.saleId, number:row.invoice, sessionId:row.sessionId || row.saleId, table:row.table,
      tableId:row.tableId, saleChannel:row.saleChannel, createdAt:row.date, payerName:row.payer, waiterName:row.waiter,
      reference:row.reference, payments:row.payments, paymentMethod:row.isMixed ? "mixed" : row.payments?.[0]?.method,
      checkoutAccepted:true, totals:{subtotal:row.subtotal, discount:row.discount, tax:row.tax, serviceFee:row.service, total:row.total},
      baseTotal:row.subtotal - row.discount + row.tax + row.service,
      tipAmount:Math.max(0, row.total - (row.subtotal - row.discount + row.tax + row.service)),
      items:list(row.items,"los detalles de venta").map(line => ({id:line.lineId, menu_item_id:line.menuItemId,
        item_name:line.name, quantity:line.quantity, unit_price:line.unitPrice,
        unit_cost:line.quantity ? line.cost / line.quantity : 0, status:"served"}))};
  }
  async function collect({rpc, report, update, shiftKey}) {
    const filters = {dateFrom:"1900-01-01", dateTo:"9999-12-31", paymentMethod:"all", limit:500};
    update("Leyendo el catálogo, las cuentas abiertas y los saldos…");
    const before = await report("status");
    const [core, admin, inventory, shift, first] = await Promise.all([
      rpc("get_bootstrap_data"), rpc("get_admin_snapshot"), report("get_inventory"),
      report("get_sales_shift"), report("get_income_report", {filters})
    ]);
    if (!core?.business || !Array.isArray(core.tables) || !Array.isArray(core.categories) || !Array.isArray(core.items)) throw new Error("Catálogo inicial incompleto.");
    const sessions = list(admin?.sessions,"las cuentas");
    sessions.forEach(row => {
      list(row.session_items,"los consumos");
      if (admin.pos_features?.abonos) list(row.session_payments,"los abonos");
    });
    const rows = list(first.recordRows,"el índice de ventas");
    const sales = new Map(list(first.records,"las ventas").map(row => [row.saleId,row]));
    const remaining = rows.filter(row => !sales.has(row.saleId));
    for (let i = 0; i < remaining.length; i += 300) {
      update("Importando ventas · " + sales.size + " de " + first.totalRecords);
      const page = await report("get_income_report", {filters:{...filters, revision:first.revision, pageRows:remaining.slice(i,i+300)}});
      if (page.stale) throw new Error("El historial cambió durante la importación. Vuelve a intentarlo.");
      list(page.records,"la página de ventas").forEach(row => sales.set(row.saleId,row));
    }
    if (sales.size !== first.totalRecords || rows.length !== sales.size || rows.some(row => !sales.has(row.saleId))) throw new Error("El total de ventas recibido está incompleto.");
    let cursor = null, revision;
    const movements = [], seen = new Set();
    do {
      update("Importando movimientos · " + movements.length);
      const page = await report("get_inventory_movements",{limit:800, cursor, revision});
      if (page.stale || (revision !== undefined && revision !== page.revision)) throw new Error("El inventario cambió durante la importación.");
      revision = page.revision;
      movements.push(...list(page.movements,"los movimientos"));
      cursor = page.hasMore ? page.nextCursor : null;
      if (page.hasMore && (!cursor || seen.has(cursor))) throw new Error("Paginación de movimientos incompleta.");
      seen.add(cursor);
    } while (cursor);
    const [after, finalAdmin, finalCore] = await Promise.all([
      report("status"), rpc("get_admin_snapshot"), rpc("get_bootstrap_data")
    ]);
    const signature = accounts => JSON.stringify(accounts.map(row => [row.id,row.updated_at,
      (row.session_items || []).map(i=>[i.id,i.quantity,i.unit_price,i.status,i.updated_at]).sort(),
      (row.session_payments || []).map(p=>[p.id,p.amount]).sort()]).sort());
    const coreSignature = value => JSON.stringify([value.business,
      ...["tables","categories","items"].map(key=>list(value[key],key).slice().sort((a,b)=>String(a.id).localeCompare(String(b.id))))]);
    if (coreSignature(core) !== coreSignature(finalCore) ||
        before.historyRevision !== after.historyRevision || before.movementRevision !== after.movementRevision ||
        first.revision !== after.historyRevision || revision !== after.movementRevision ||
        signature(sessions) !== signature(list(finalAdmin.sessions,"las cuentas"))) {
      throw new Error("Hubo cambios en el negocio mientras se copiaban los datos. Reintenta al terminar el cobro en curso.");
    }
    const items = list(inventory.items,"el inventario"), stock = {};
    const catalog = new Map(core.items.map(row => [row.id,row]));
    for (const item of items) {
      if (!item.productId || Object.hasOwn(stock,item.productId)) throw new Error("Producto sin identificador único.");
      stock[item.productId] = {code:item.code, costPrice:item.costPrice, stock:item.stock, minStock:item.minStock,
        unit:item.unit, updatedAt:item.updatedAt, version:item.version};
      if (!catalog.has(item.productId)) catalog.set(item.productId, {id:item.productId,is_active:true});
      const row = catalog.get(item.productId);
      row.name = item.name || row.name;
      row.price = item.salePrice ?? row.price ?? 0;
    }
    list(shift.shifts,"los turnos");
    const k = NapolesStore.keys;
    k.shift = shiftKey;
    const summary = {version:1, at:new Date().toISOString(), invoices:sales.size, movements:movements.length,
      accounts:sessions.length, products:items.length};
    update("Guardando la copia inicial y verificando IndexedDB…");
    return new Map([[k.installed,summary], [k.core,{tables:core.tables,categories:core.categories,items:[...catalog.values()]}],
      [k.business,core.business],[k.accounts,sessions],[k.sales,[...sales.values()].map(invoice)],
      [k.stock,stock],[k.movements,movements.reverse()],[shiftKey,{shift:shift.shift,shifts:shift.shifts,pending:null}]]);
  }
  async function initialize(remote, token, shiftKey, update) {
    if (NapolesStore.has(NapolesStore.keys.installed)) return;
    const allowed = new Set(["status","get_inventory","get_inventory_movements","get_sales_shift","get_income_report"]);
    const rpc = async name => {
      const {data,error} = await remote.rpc(name, name === "get_bootstrap_data" ? {auth_token:token,table_access_code:""} : {auth_token:token});
      if (error) throw new Error(error.message);
      return data;
    };
    const report = async (action, payload = {}) => {
      if (!allowed.has(action)) throw new Error("Lectura inicial desconocida.");
      const response = await fetch(APPS_SCRIPT_CONFIG.webAppUrl,{method:"POST",headers:{"Content-Type":"text/plain;charset=utf-8"},
        body:JSON.stringify({action,payload,authToken:token,origin:APPS_SCRIPT_CONFIG.bootstrapOrigin || location.origin}), cache:"no-store",signal:AbortSignal.timeout(90000)});
      if (!response.ok) throw new Error("El origen respondió con estado " + response.status);
      const value = await response.json();
      if (!value?.ok) throw new Error(value?.error || "No se pudo verificar la fuente.");
      return value;
    };
    const entries = await collect({rpc,report,shiftKey,update});
    await NapolesStore.write(entries);
  }
  return {initialize,collect};
})();
