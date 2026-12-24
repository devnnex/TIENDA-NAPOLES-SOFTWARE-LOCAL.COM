const NapolesPOS = (() => {
  const k = NapolesStore.keys;
  const localTables = new Set(["table_sessions","session_items","menu_items","menu_categories"]);
  const cloudTables = new Set(["service_requests","app_users","business_settings","restaurant_tables"]);
  const cloudRpcs = new Set(["login","logout","get_current_user","get_initial_setup_status","bootstrap_first_admin",
    "list_users","save_user","delete_user","acknowledge_service_requests","resolve_bill","list_chat_messages",
    "send_chat_message","close_chat_session","save_table_zones","get_service_request_queue","create_service_request",
    "create_service_requests_batch","pos_list_menu_cards","pos_save_menu_card","pos_delete_menu_card","pos_reorder_menu_cards","pos_get_menu_cards"]);
  let user, queue = Promise.resolve();
  const serial = task => { const next = queue.then(task); queue = next.catch(() => {}); return next; };
  const now = () => new Date().toISOString();
  const errorResult = error => ({data:null,error:{message:error.message}});
  const result = work => Promise.resolve().then(work).then(data => ({data,error:null}), errorResult);
  const forbid = () => { throw new Error("Esta operación requiere una sesión autorizada."); };
  function check() { if (!user?.id || user.is_active === false || !NapolesStore.has(k.installed)) forbid(); }
  function accounts() { return NapolesStore.get(k.accounts,[]); }
  function core() { return NapolesStore.get(k.core,{tables:[],items:[],categories:[]}); }
  function amounts(account) {
    return {total:(account.session_items || []).reduce((sum,i) => sum + (i.status === "cancelled" ? 0 : Number(i.quantity) * Math.round(i.unit_price)),0),
      paid:(account.session_payments || []).reduce((sum,p) => sum + Number(p.amount),0)};
  }
  function openAccount(all,id) {
    const account = all.find(a => a.id === id);
    if (!account || account.status !== "open") throw new Error("La cuenta ya está cerrada.");
    return account;
  }
  function checkBalance(account) {
    const {total,paid} = amounts(account);
    if (paid > total) throw new Error("El consumo quedaría por debajo de los abonos.");
  }
  function uniqueTable(all, row) {
    if (row.status === "open" && row.table_id && all.some(a=>a.id !== row.id && a.status === "open" && a.table_id === row.table_id))
      throw new Error("Esta mesa ya tiene una cuenta abierta.");
  }
  function sessionPatch(all, row, patch) {
    const updated = {...row,...patch,updated_at:now()};
    uniqueTable(all,updated);
    if (patch.status === "closed") {
      const balance = amounts(row);
      if (balance.paid > balance.total || Number(patch.total) !== balance.total) throw new Error("El saldo de la cuenta cambió.");
    }
    if (patch.table_id) {
      updated.restaurant_tables = core().tables.find(t => t.id === patch.table_id);
      updated.session_items = (row.session_items || []).map(i => ({...i,table_id:patch.table_id}));
    }
    Object.assign(row,updated);
    return row;
  }
  class Query {
    constructor(table) { this.table=table; this.filters=[]; this.mode="read"; }
    select() { return this; }
    single() { this.one=true; return this; }
    maybeSingle() { this.optional=true; return this; }
    eq(field,v) { this.filters.push(row=>row[field] === v); return this; }
    neq(field,v) { this.filters.push(row=>row[field] !== v); return this; }
    in(field,v) { this.filters.push(row=>v.includes(row[field])); return this; }
    order(field,{ascending=true}={}) { this.sort=(a,b)=>String(a[field]).localeCompare(String(b[field]))*(ascending?1:-1); return this; }
    limit(n) { this.count=n; return this; }
    abortSignal() { return this; }
    insert(rows) { this.mode="insert"; this.payload=rows; return this; }
    update(row) { this.mode="update"; this.payload=row; return this; }
    delete() { this.mode="delete"; return this; }
    then(resolve,reject) { return result(()=>serial(()=>this.run())).then(resolve,reject); }
    async run() {
      check();
      const catalog = this.table.startsWith("menu_");
      const cfg = catalog ? core() : null;
      const all = catalog ? [] : accounts();
      const collection = this.table === "menu_items" ? "items" : "categories";
      const rows = catalog ? cfg[collection] : this.table === "table_sessions" ? all : all.flatMap(a=>a.session_items || []);
      let picked = rows.filter(row=>this.filters.every(f=>f(row)));
      if (this.sort) picked.sort(this.sort);
      if (this.count != null) picked=picked.slice(0,this.count);
      if (this.mode !== "read") {
        if (catalog && !["admin","boss"].includes(user.role)) forbid();
        if (this.mode === "delete") throw new Error("Los registros locales se conservan en el historial permanente.");
        if (this.mode === "insert") {
          picked = [];
          for (const payload of [].concat(this.payload)) {
            const id = payload.id || crypto.randomUUID();
            const old = rows.find(r=>r.id === id);
            if (old) { picked.push(old); continue; }
            const row = {id,created_at:now(),updated_at:now(),...payload};
            if (catalog) cfg[collection].push(row);
            else if (this.table === "table_sessions") {
              Object.assign(row,{opened_at:row.opened_at || now(),status:row.status || "open",session_items:[],session_payments:[],
                restaurant_tables:core().tables.find(t=>t.id === row.table_id),assigned_waiter:user});
              uniqueTable(all,row); all.push(row);
            } else {
              const account = openAccount(all,row.session_id);
              row.status ||= "served"; (account.session_items ||= []).push(row);
              account.updated_at = now(); checkBalance(account);
            }
            picked.push(row);
          }
        } else if (this.mode === "update") {
          for (const row of picked) {
            if (this.table === "table_sessions") sessionPatch(all,row,this.payload);
            else { Object.assign(row,this.payload,{updated_at:now()});
              if (!catalog) { const account=openAccount(all,row.session_id); account.updated_at=now(); checkBalance(account); } }
          }
        } else {
          if (!catalog) throw new Error("Las cuentas se cierran desde Caja.");
          cfg[collection] = rows.filter(row=>!picked.includes(row));
        }
        await NapolesStore.write([[catalog?k.core:k.accounts,catalog?cfg:all]]);
      }
      if (this.one && picked.length !== 1) throw new Error("Registro local no encontrado.");
      return this.one || this.optional ? picked[0] || null : picked;
    }
  }
  async function localRpc(name,p) {
    check();
    if (name === "get_bootstrap_data") return {...core(),business:NapolesStore.get(k.business,{})};
    const all = accounts();
    if (name === "get_admin_snapshot") return {sessions:all.filter(row=>row.status==="open"),requests:[],pos_features:{abonos:true,turnos:true,remote_drawer:false}};
    const session = all.find(a => a.id === p.p_session_id);
    if (name === "get_table_session_for_sync") return {session:session || null};
    if (name === "get_session_payments") return {payments:session?.session_payments || []};
    if (name === "record_session_payment") {
      const existing = all.flatMap(a=>a.session_payments || []).find(row=>row.id === p.payment_id);
      if (existing) {
        if (existing.session_id !== p.p_session_id || existing.amount !== p.p_amount || existing.payment_method !== p.p_method) throw new Error("El número de abono ya existe.");
        return {payment:existing,duplicate:true};
      }
      const account=openAccount(all,p.p_session_id), balance=amounts(account);
      if (!Number.isSafeInteger(p.p_amount) || p.p_amount<=0 || p.p_amount > balance.total-balance.paid || !["cash","transfer","breb","card"].includes(p.p_method))
        throw new Error("El abono no es válido para el saldo actual.");
      const payment={id:p.payment_id,session_id:account.id,amount:p.p_amount,payment_method:p.p_method,reference:p.p_reference || "",
        created_at:p.p_created_at || now(),created_by_user_id:user.id,received_by_user_id:user.id,received_by_name:user.full_name};
      (account.session_payments ||= []).push(payment); account.updated_at=now();
      await NapolesStore.write([[k.accounts,all]]); return {payment,duplicate:false};
    }
    if (name === "replay_table_session_change") {
      if (!session) throw new Error("Cuenta desconocida.");
      if (session.status === "closed" && p.p_patch.status === "closed" && session.closed_at === p.p_patch.closed_at) return {session,duplicate:true};
      if ((p.p_expected_status && session.status !== p.p_expected_status) || (p.p_expected_paid != null && amounts(session).paid !== p.p_expected_paid)) throw new Error("La cuenta cambió antes del cobro.");
      sessionPatch(all,session,p.p_patch);
      await NapolesStore.write([[k.accounts,all]]); return {session,duplicate:false};
    }
    throw new Error("Operación local desconocida: " + name);
  }
  return {setUser:current=>{user=current;window.NapolesCurrentUser=current;},core,accounts,serial,
    from:(name,remote)=>localTables.has(name)?new Query(name):cloudTables.has(name)?remote.from(name):(()=>{throw new Error("Tabla no habilitada: "+name);})(),
    rpc:(name,payload,remote)=>cloudRpcs.has(name)?remote.rpc(name,payload):result(()=>serial(()=>localRpc(name,payload))),
    refreshPublic:async remote=>{
      if (!user || !navigator.onLine) return;
      const brand = await remote.from("business_settings").select("*").eq("is_primary",true).maybeSingle();
      await serial(async ()=>{
        const updates=[];
        if (!brand.error && brand.data?.id && JSON.stringify(brand.data)!==JSON.stringify(NapolesStore.get(k.business))) updates.push([k.business,brand.data]);
        if (updates.length) await NapolesStore.write(updates);
      });
    }
  };
})();
