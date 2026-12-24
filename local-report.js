/* The Windows installation keeps every POS operation on its own durable ledger.
   This small adapter serves reports directly from that ledger. */
NapolesPOS.captureRequests = async (rows, remote) => {
  if (!navigator.onLine) return false;
  let changed=false;
  const ids = [...new Set((Array.isArray(rows) ? rows : []).map(row => String(row.session_id || "")).filter(Boolean))];
  for (const id of ids) {
    const previous = NapolesPOS.accounts().find(row => row.id === id);
    if (previous?.status === "closed") continue;
    const response = await remote.from("table_sessions").select("*,session_items(*)")
      .eq("id", id).eq("status", "open").maybeSingle();
    if (response.error || !response.data) continue;
    const all = NapolesPOS.accounts();
    const current = all.find(row => row.id === id);
    const known = new Set((current?.session_items || []).map(row => row.id));
    const fresh = (response.data.session_items || []).filter(row => row.id && !known.has(row.id));
    if (current && !fresh.length) continue;
    const session = {...(current || response.data),
      session_items:[...(current?.session_items || []),...fresh],
      session_payments:current?.session_payments || response.data.session_payments || [],
      restaurant_tables:NapolesPOS.core().tables.find(table=>table.id===response.data.table_id),
      assigned_waiter:window.NapolesCurrentUser||current?.assigned_waiter};
    await NapolesStore.write([[NapolesStore.keys.accounts,
      current?all.map(row=>row.id===id?session:row):[...all,session]]]);
    changed=true;
    window.dispatchEvent(new CustomEvent("napoles-local-session-imported",{detail:{id}}));
  }
  return changed;
};

NapolesPOS.report = async (action,payload={}) => {
  const keys=NapolesStore.keys;
  if(action==="status") {
    const sales=NapolesStore.get(keys.sales,[]),movements=NapolesStore.get(keys.movements,[]);
    return {ok:true,version:"1.0.0",configured:true,
      historyRevision:String(sales.length)+":"+String(sales.at(-1)?.id||""),
      movementRevision:String(movements.length)+":"+String(movements.at(-1)?.movementId||"")};
  }
  if(action==="get_inventory") {
    const stock=NapolesStore.get(keys.stock,{}),catalog=NapolesPOS.core().items;
    return {ok:true,everInitialized:true,items:Object.entries(stock).map(([productId,item])=>{
      const product=catalog.find(row=>String(row.id)===String(productId))||{};
      return {productId,...item,name:product.name||"Producto",salePrice:product.price||0};
    })};
  }
  if(action==="get_inventory_movements") {
    const movements=NapolesStore.get(keys.movements,[]);
    const limit=Math.max(1,Math.min(800,Number(payload.limit)||800));
    const end=payload.cursor?Math.min(movements.length,Number(payload.cursor)):movements.length;
    const start=Math.max(0,end-limit);
    return {ok:true,movements:movements.slice(start,end).reverse(),revision:"local",
      nextCursor:start||null,hasMore:start>0};
  }
  if(action==="update_inventory_movement_cost") {
    const movements=NapolesStore.get(keys.movements,[]),stock=NapolesStore.get(keys.stock,{});
    const movement=movements.find(row=>String(row.movementId)===String(payload.movementId)),cost=Number(payload.unitCost);
    if(!movement||movement.delta<=0||!/^(NUEVO_PRODUCTO|ENTRADA)/i.test(String(movement.type||""))
      ||!Number.isFinite(cost)||cost<0)
      return {ok:false,retryable:false,error:"El registro de compra ya no está disponible."};
    movement.unitCost=cost;
    if(stock[movement.productId])stock[movement.productId].costPrice=cost;
    await NapolesStore.write([[keys.movements,movements],[keys.stock,stock]]);
    return {ok:true,movementId:movement.movementId,unitCost:cost};
  }
  if(action==="get_sales_shift"||action==="save_sales_shift") {
    let value=NapolesStore.get(keys.shift,null);
    if(action==="save_sales_shift"&&value?.pending) {
      value={...value,pending:null};
      await NapolesStore.write([[keys.shift,value]]);
    }
    if(!value)throw new Error("El turno local no está inicializado.");
    return {ok:true,shift:value.shift||null,shifts:value.shifts||[]};
  }
  if(action==="get_income_report") {
    const filters=payload.filters||{}, invoices=NapolesStore.get(keys.sales,[]);
    const normalize=value=>String(value||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
    const dateKey=value=>{
      const date=new Date(value);
      return Number.isNaN(date.getTime())?String(value||"").slice(0,10):
        String(date.getFullYear())+"-"+String(date.getMonth()+1).padStart(2,"0")+"-"+String(date.getDate()).padStart(2,"0");
    };
    const rows=invoices.map(invoice=>{
      const items=(invoice.items||[]).map(item=>{
        const quantity=Number(item.quantity||0),price=Number(item.unit_price||0),cost=quantity*Number(item.unit_cost||0);
        return {lineId:item.id,menuItemId:item.menu_item_id,name:item.item_name||"Producto",quantity,
          unitPrice:price,total:quantity*price,cost,profit:quantity*price-cost};
      });
      const payments=(invoice.payments||[]).map(payment=>({method:payment.method,amount:Number(payment.amount||0),reference:invoice.reference||""}));
      const subtotal=Number(invoice.totals?.subtotal||0),discount=Number(invoice.totals?.discount||0);
      const tax=Number(invoice.totals?.tax||0),service=Number(invoice.totals?.serviceFee||0),total=Number(invoice.totals?.total||0);
      return {saleId:String(invoice.id||invoice.sessionId),invoice:invoice.number||"Factura",sessionId:invoice.sessionId||"",
        saleChannel:invoice.saleChannel,tableId:invoice.tableId,table:invoice.table||"Mesa",date:invoice.createdAt,
        payer:invoice.payerName||"",waiter:invoice.waiterName||"",subtotal,discount,tax,service,total,
        cost:items.reduce((sum,item)=>sum+item.cost,0),reference:invoice.reference||"",
        isMixed:invoice.paymentMethod==="mixed"||payments.length>1,payments,items};
    }).filter(row=>{
      const day=dateKey(row.date);
      if(filters.dateFrom&&day<filters.dateFrom)return false;
      if(filters.dateTo&&day>filters.dateTo)return false;
      if(filters.startAt&&Date.parse(row.date)<Date.parse(filters.startAt))return false;
      if(filters.endAt&&Date.parse(row.date)>=Date.parse(filters.endAt))return false;
      if(filters.paymentMethod==="mixed"&&!row.isMixed)return false;
      if(filters.paymentMethod&&filters.paymentMethod!=="all"&&filters.paymentMethod!=="mixed"
        &&!row.payments.some(payment=>payment.method===filters.paymentMethod))return false;
      return !filters.query||normalize([row.saleId,row.invoice,row.table,row.payer,row.waiter,row.reference,
        ...row.items.map(item=>item.name)].join(" ")).includes(normalize(filters.query));
    }).sort((a,b)=>String(b.date).localeCompare(String(a.date)));
    const status=await NapolesPOS.report("status");
    if(Array.isArray(filters.pageRows)){
      const selected=new Set(filters.pageRows.map(row=>String(row.saleId)));
      return {ok:true,records:rows.filter(row=>selected.has(row.saleId)),revision:status.historyRevision,
        intervalApplied:true,generatedAt:new Date().toISOString()};
    }
    const limit=Math.max(50,Math.min(500,Number(filters.limit)||300)),records=rows.slice(0,limit);
    const totals=rows.reduce((sum,row)=>{
      sum.income+=row.total;sum.sales++;sum.subtotal+=row.subtotal;sum.discount+=row.discount;
      sum.tax+=row.tax;sum.service+=row.service;sum.cost+=row.cost;sum.profit+=row.total-row.cost;
      for(const payment of row.payments){const method=["cash","transfer","breb","card"].includes(payment.method)?payment.method:"other";sum[method]+=payment.amount;}
      return sum;
    },{income:0,sales:0,subtotal:0,discount:0,tax:0,service:0,cost:0,profit:0,cash:0,transfer:0,breb:0,card:0,other:0});
    totals.averageTicket=totals.sales?totals.income/totals.sales:0;
    return {ok:true,filters,records,totals,recordRows:rows.map((row,index)=>({row:index+2,saleId:row.saleId})),
      recordKeys:rows.map(row=>row.saleId),revision:status.historyRevision,totalRecords:rows.length,
      truncated:rows.length>records.length,generatedAt:new Date().toISOString(),intervalApplied:true,pendingCount:0};
  }
  throw new Error("La operación no está disponible en el historial local.");
};
