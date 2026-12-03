"use strict";
/*
 * Customer accounts (phone / tablet version).
 *  - One ledger per customer. Every movement is a row that is never edited or deleted (a mistake is fixed by another row).
 *    Balance = sum of the rows. Above zero = what they owe. Below zero = store credit, used first on the next account sale.
 *  - Charge accounts (limit + payment terms), taking payments, store credit, ageing, statements, "what they bought".
 *  - Price levels (for example "Contractor 15%") that price the register lines when a customer on that level is picked.
 * Everything is kept on this device in state.ledger and state.priceLevels, and goes into the backup file with the rest.
 * Uses the till's own helpers from app.js (state, openModal, closeModal, esc, money, r2, audit, saveState, isManager,
 * session, cart, els, currentShift, dayStr, todayStr). It never works out tax.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const usd = (n) => "$" + money(n);
  const cents = (x) => Math.round((Number(x) || 0) * 100);
  const KIND = { charge: "Sale on account", payment: "Payment", return: "Return", void: "Sale voided", credit: "Store credit", payout: "Credit paid out", adjust: "Adjustment" };
  const METHODS = ["Cash", "Card", "Cheque", "Transfer"];
  const when = (iso) => new Date(iso).toLocaleDateString("en-BS");
  const custOf = (id) => state.customers.find((c) => c.id === id);
  const sameDay = (iso) => new Date(iso).toLocaleDateString("en-CA");

  function ledger() { if (!Array.isArray(state.ledger)) state.ledger = []; return state.ledger; }
  function levels() { if (!Array.isArray(state.priceLevels)) state.priceLevels = []; return state.priceLevels; }
  function nextSeq() { state.ledgerSeq = (Number(state.ledgerSeq) || 1000) + 1; return state.ledgerSeq; }

  // ---- dates ----
  function utc(s) { const p = String(s).split("-").map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); }
  function daysBetween(a, b) { return Math.round((utc(b) - utc(a)) / 86400000); }
  function addDaysStr(s, n) { const p = s.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2] + n).toLocaleDateString("en-CA"); }

  // ---- the ledger ----
  const entriesOf = (id) => ledger().filter((e) => e.custId === id);
  function balance(id) { return entriesOf(id).reduce((a, e) => a + cents(e.amount), 0) / 100; }
  function post(e) {
    const n = nextSeq();
    const row = Object.assign({ id: "L" + n, at: new Date().toISOString(), by: session ? session.name : "" }, e);
    if (row.kind === "payment" || row.kind === "payout") row.number = (row.kind === "payment" ? "PMT-" : "OUT-") + String(n).padStart(5, "0");
    ledger().push(row);
    return row;
  }
  const terms = (c) => Object.assign({ enabled: false, limit: 0, termsDays: 30, level: "" }, c && c.acct);

  // Payments and returns are applied to the oldest charges first. A charge is due its customer's terms after the day it was made.
  function ageing(id) {
    const t = terms(custOf(id)).termsDays;
    const es = entriesOf(id).slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    let credit = 0;
    const charges = [];
    es.forEach((e) => {
      const a = cents(e.amount);
      if (a < 0) credit += -a;
      else if (e.kind === "payout") credit -= a;
      else charges.push({ due: addDaysStr(sameDay(e.at), t), left: a });
    });
    if (credit < 0) credit = 0;
    charges.forEach((ch) => { const use = Math.min(ch.left, credit); ch.left -= use; credit -= use; });
    const b = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
    const today = todayStr();
    charges.forEach((ch) => {
      if (!ch.left) return;
      const late = daysBetween(ch.due, today);
      const k = late <= 0 ? "current" : late <= 30 ? "d30" : late <= 60 ? "d60" : late <= 90 ? "d90" : "over90";
      b[k] += ch.left;
    });
    Object.keys(b).forEach((k) => { b[k] = b[k] / 100; });
    return b;
  }

  function info(id) {
    const c = custOf(id) || {};
    const t = terms(c);
    const bal = balance(id);
    const b = ageing(id);
    const es = entriesOf(id).slice().reverse();
    const lastPayment = es.find((e) => e.kind === "payment");
    const owed = Math.max(0, bal), credit = Math.max(0, -bal);
    return {
      id, name: c.name || "", enabled: !!t.enabled, limit: Number(t.limit) || 0, termsDays: t.termsDays, level: t.level,
      balance: bal, owed, credit, buckets: b, overdue: r2(b.d30 + b.d60 + b.d90 + b.over90),
      available: t.enabled ? Math.max(0, r2(t.limit - bal)) : credit, overLimit: t.enabled && bal > t.limit + 0.004,
      lastPayment, entries: es
    };
  }

  // Can this customer be charged this much? Store credit counts first; a customer with no charge account can still spend credit they hold.
  function canCharge(id, total) {
    const c = custOf(id);
    if (!c || id === "c1") return { ok: false, msg: "Pick a named customer to charge to an account. Walk-in cannot." };
    const t = terms(c), bal = balance(id);
    if (!t.enabled) {
      if (bal < 0 && r2(bal + total) <= 0.004) return { ok: true, msg: `Uses store credit ${usd(-bal)}.` };
      return { ok: false, msg: bal < 0 ? `Store credit ${usd(-bal)} does not cover this sale. No charge account.` : `${c.name} has no charge account. A manager can open one in Customers > Account.` };
    }
    if (r2(bal + total) > t.limit + 0.004) return { ok: false, msg: `Over the credit limit: owes ${usd(Math.max(0, bal))} of ${usd(t.limit)}.` };
    return { ok: true, msg: bal < 0 ? `Store credit ${usd(-bal)} is used first.` : `Owes ${usd(bal)} of ${usd(t.limit)} limit.` };
  }

  // ---- postings from the till ----
  function postCharge(sale) {
    post({ custId: sale.customerId, kind: "charge", amount: r2(sale.total), sale: sale.receiptNo });
    const t = terms(custOf(sale.customerId));
    sale.acct = { balanceAfter: balance(sale.customerId), due: addDaysStr(sameDay(sale.at), t.termsDays) };
    audit("sale on account", `${sale.receiptNo} ${sale.customerName} $${money(sale.total)}`);
  }
  function onReturn(sale, ret) {
    (ret.pay || []).forEach((p) => {
      if (p.method === "On account") post({ custId: sale.customerId, kind: "return", amount: -r2(p.amount), sale: sale.receiptNo, return: ret.id });
      else if (p.method === "Store credit") post({ custId: sale.customerId, kind: "credit", amount: -r2(p.amount), sale: sale.receiptNo, return: ret.id, note: "Return kept as store credit" });
    });
  }
  function onVoid(sale) {
    paymentsOf(sale).filter((p) => p.method === "On account").forEach((p) => post({ custId: sale.customerId, kind: "void", amount: -r2(p.amount), sale: sale.receiptNo }));
  }

  // ---- numbers for the cash drawer and the end-of-day report ----
  // Payments are stored as negative amounts (cash in), payouts as positive (cash out): either way the drawer moves by -amount.
  function cashNet(from, to) {
    let s = 0;
    ledger().forEach((e) => {
      if (e.at < from || e.at > to || e.method !== "Cash") return;
      if (e.kind === "payment" || e.kind === "payout") s -= cents(e.amount);
    });
    return s / 100;
  }
  function dayTotals(day) {
    const t = { cash: 0, card: 0, cheque: 0, transfer: 0, received: 0 };
    const key = { Cash: "cash", Card: "card", Cheque: "cheque", Transfer: "transfer" };
    ledger().forEach((e) => {
      if (sameDay(e.at) !== day || !key[e.method]) return;
      if (e.kind === "payment") { t[key[e.method]] = r2(t[key[e.method]] - e.amount); t.received = r2(t.received - e.amount); }
      else if (e.kind === "payout") t[key[e.method]] = r2(t[key[e.method]] - e.amount);
    });
    return t;
  }
  function owedAsOf(day) {
    const by = {};
    ledger().forEach((e) => { if (sameDay(e.at) <= day) by[e.custId] = (by[e.custId] || 0) + cents(e.amount); });
    return Object.values(by).reduce((a, v) => a + Math.max(0, v), 0) / 100;
  }

  // ---- receipts ----
  function receiptExtra(sale) {
    const p = (sale.payments || [])[0];
    if (!p || p.method !== "On account") return "";
    const a = sale.acct || {};
    return `<hr class="dash" /><div class="center bold">CHARGED TO ACCOUNT</div>
      ${a.balanceAfter != null ? `<div class="row"><span>Balance after this sale</span><span>${a.balanceAfter < 0 ? "credit " + usd(-a.balanceAfter) : usd(a.balanceAfter)}</span></div>` : ""}
      ${a.due ? `<div class="row"><span>Payment due</span><span>${esc(a.due)}</span></div>` : ""}
      <div class="tiny" style="margin-top:16px">Signature: ______________________</div>`;
  }
  const rrow = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  function printPaymentReceipt(name, e, bal) {
    const st = state.settings || {};
    els.printRoot.innerHTML = `<article class="receipt">
      <div class="center store">${esc(st.storeName || "")}</div>
      <div class="center">${esc(st.addr1 || "")}</div><div class="center">${esc(st.addr2 || "")}</div><div class="center">${esc(st.phone || "")}</div>
      <hr class="dash" /><div class="center bold">PAYMENT RECEIVED</div>
      ${rrow("Receipt", esc(e.number))}${rrow("Date", esc(new Date(e.at).toLocaleString("en-BS")))}
      ${rrow("Customer", esc(name))}${rrow("Received by", esc(e.by))}
      <hr class="dash" />
      ${rrow("Paid by", esc(e.method))}${e.reference ? rrow("Reference", esc(e.reference)) : ""}
      <div class="row bold"><span>AMOUNT PAID</span><span>${usd(-e.amount)}</span></div>
      <hr class="dash" />
      ${bal < 0 ? rrow("Store credit now", usd(-bal)) : rrow("Balance now owing", usd(bal))}
      <div class="center tiny">Thank you</div></article>`;
    window.print();
  }

  // ---------------------------------------------------------------------------------------------
  // The account panel (Customers > Account)
  // ---------------------------------------------------------------------------------------------
  const cell = (a, b) => `<div><span>${esc(a)}</span><strong>${b}</strong></div>`;
  function table(head, rows, numFrom) {
    const num = (i) => (i >= numFrom ? ' class="num"' : "");
    return `<div class="table-wrap"><table class="data-table"><thead><tr>${head.map((h, i) => `<th${num(i)}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${
      rows.map((r) => `<tr>${r.map((c, i) => `<td${num(i)}>${c}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${head.length}">Nothing here yet.</td></tr>`}</tbody></table></div>`;
  }

  function openAccount(id) {
    const a = info(id), c = custOf(id) || {};
    const b = a.buckets;
    openModal(`
      <h3>${esc(a.name)}</h3>
      <p class="hint">${esc(c.phone || "")}${a.level ? ` · price level: ${esc((levels().find((l) => l.id === a.level) || {}).name || "")}` : ""}${a.enabled ? ` · ${a.termsDays}-day terms` : " · no charge account"}</p>
      <div class="report-grid">
        ${a.credit ? cell("Store credit", usd(a.credit)) : cell("Owes", `<span class="${a.owed ? "low" : ""}">${usd(a.owed)}</span>`)}
        ${a.enabled ? cell("Credit limit", usd(a.limit)) + cell("Available", usd(a.available)) : ""}
        ${a.overdue ? cell("Overdue", `<span class="low">${usd(a.overdue)}</span>`) : ""}
        ${a.lastPayment ? cell("Last payment", `${usd(-a.lastPayment.amount)} ${esc(when(a.lastPayment.at))}`) : ""}
      </div>
      ${a.owed ? `<p class="hint">Not yet due ${usd(b.current)} · 1-30 days late ${usd(b.d30)} · 31-60 ${usd(b.d60)} · 61-90 ${usd(b.d90)} · over 90 ${usd(b.over90)}</p>` : ""}
      ${a.overLimit ? `<p class="low">Over the credit limit.</p>` : ""}
      <div class="toolbar">
        <button type="button" class="primary" id="acPay">Take payment</button>
        <button type="button" class="ghost" id="acStatement">Statement</button>
        <button type="button" class="ghost" id="acHistory">What they bought</button>
        ${isManager() ? `<button type="button" class="ghost" id="acTerms">Account terms</button><button type="button" class="ghost" id="acAdjust">Adjust</button>${a.credit ? `<button type="button" class="ghost" id="acPayout">Pay out credit</button>` : ""}` : ""}
      </div>
      <h4>Recent activity</h4>
      ${table(["Date", "What", "Detail", "Amount"], a.entries.slice(0, 15).map((e) => [
        esc(when(e.at)), esc(KIND[e.kind] || e.kind), esc([e.sale, e.method, e.reference, e.note].filter(Boolean).join(" · ")),
        `${e.amount < 0 ? "-" : ""}${usd(Math.abs(e.amount))}`]), 3)}
      <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Close</button></div>`);
    $("modalCancel").onclick = closeModal;
    $("acPay").onclick = () => paymentForm(id);
    $("acStatement").onclick = () => statementForm(id);
    $("acHistory").onclick = () => historyView(id);
    if (isManager()) {
      $("acTerms").onclick = () => termsForm(id);
      $("acAdjust").onclick = () => adjustForm(id);
      if ($("acPayout")) $("acPayout").onclick = () => payoutForm(id);
    }
  }
  const back = (id) => () => openAccount(id);
  const methodSelect = (name) => `<select name="${name}">${METHODS.map((m) => `<option>${m}</option>`).join("")}</select>`;
  const wireRef = (f, rowId) => { f.elements.method.onchange = () => $(rowId).classList.toggle("hidden", !["Cheque", "Transfer"].includes(f.elements.method.value)); };

  // ---- take a payment (any signed-in person) ----
  function paymentForm(id) {
    const a = info(id);
    let ref = "acct-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8); // sending the same payment twice saves it once
    openModal(`
      <h3>Payment from ${esc(a.name)}</h3>
      <p class="hint">${a.owed ? `Owes ${usd(a.owed)}.` : "Owes nothing at the moment."}</p>
      <form class="stack-form" id="payForm">
        <label>Amount<input name="amount" type="number" min="0.01" step="0.01" value="${a.owed ? money(a.owed) : ""}" required></label>
        <label>Paid by${methodSelect("method")}</label>
        <label id="payRefRow" class="hidden">Cheque number / transfer reference<input name="reference" maxlength="60" autocomplete="off"></label>
        <label>Note (optional)<input name="note" maxlength="200"></label>
        <div class="modal-actions"><button type="button" class="ghost" id="payBack">Back</button><button class="primary" type="submit">Take payment</button></div>
      </form>`);
    const f = $("payForm");
    $("payBack").onclick = back(id);
    wireRef(f, "payRefRow");
    f.onsubmit = (e) => {
      e.preventDefault();
      const amt = r2(f.elements.amount.value), method = f.elements.method.value, reference = f.elements.reference.value.trim();
      if (!(amt > 0)) return alert("Type the amount received.");
      if (["Cheque", "Transfer"].includes(method) && !reference) return alert("Type the cheque number or transfer reference.");
      if (method === "Cash" && !currentShift()) return alert("Open the cash drawer first (Drawer), then take the payment.");
      if (ledger().some((x) => x.clientRef === ref)) return openAccount(id);
      if (amt > a.owed + 0.004 && !confirm(`${usd(amt)} is more than they owe (${usd(a.owed)}).\n\nOK = keep the extra ${usd(r2(amt - a.owed))} as store credit.\nCancel = go back and change the amount.`)) return;
      const entry = post({ custId: id, kind: "payment", amount: -amt, method, reference, note: f.elements.note.value.trim(), clientRef: ref });
      audit("account payment", `${a.name} $${money(amt)} ${method}`);
      saveState();
      renderCustomers();
      printPaymentReceipt(a.name, entry, balance(id));
      openAccount(id);
    };
  }

  // ---- manager: account terms ----
  function termsForm(id) {
    const c = custOf(id), t = terms(c), a = info(id);
    openModal(`
      <h3>Account terms: ${esc(c.name)}</h3>
      <form class="stack-form" id="termsForm">
        <label class="inline"><input name="enabled" type="checkbox" ${t.enabled ? "checked" : ""}> Allow charging to an account</label>
        <label>Credit limit ($)<input name="limit" type="number" min="0" step="0.01" value="${money(t.limit)}"></label>
        <label>Payment terms (days after the sale)<input name="days" type="number" min="0" max="365" step="1" value="${esc(t.termsDays)}"></label>
        <label>Price level<select name="level"><option value="">None (list price)</option>${levels().map((l) => `<option value="${esc(l.id)}"${t.level === l.id ? " selected" : ""}>${esc(l.name)}</option>`).join("")}</select></label>
        <div class="modal-actions"><button type="button" class="ghost" id="tBack">Back</button><button class="primary" type="submit">Save</button></div>
      </form>`);
    $("tBack").onclick = back(id);
    $("termsForm").onsubmit = (e) => {
      e.preventDefault();
      const f = e.target.elements;
      if (!f.enabled.checked && a.owed > 0.004) return alert(`${c.name} still owes ${usd(a.owed)}. Take the payment before closing the account.`);
      if (f.enabled.checked && !(Number(f.limit.value) > 0)) return alert("Type a credit limit above 0, or untick the box.");
      c.acct = { enabled: f.enabled.checked, limit: r2(f.limit.value), termsDays: Math.max(0, Math.round(Number(f.days.value) || 0)), level: f.level.value };
      audit("account terms", `${c.name} ${c.acct.enabled ? "limit $" + money(c.acct.limit) + ", " + c.acct.termsDays + " days" : "closed"}`);
      saveState(); renderCustomers(); openAccount(id);
    };
  }

  // ---- manager: adjust, pay out credit ----
  function adjustForm(id) {
    const a = info(id);
    openModal(`
      <h3>Adjust ${esc(a.name)}'s account</h3>
      <p class="hint">Use this to fix a mistake. It adds a new line; nothing is erased. Type a plus amount to add to what they owe, a minus amount to take it off.</p>
      <form class="stack-form" id="adjForm">
        <label>Amount ($, + or -)<input name="amount" type="number" step="0.01" required></label>
        <label>Why (required)<input name="note" maxlength="200" required></label>
        <div class="modal-actions"><button type="button" class="ghost" id="adjBack">Back</button><button class="primary" type="submit">Save adjustment</button></div>
      </form>`);
    $("adjBack").onclick = back(id);
    $("adjForm").onsubmit = (e) => {
      e.preventDefault();
      const amt = r2(e.target.elements.amount.value), note = e.target.elements.note.value.trim();
      if (!amt || !note) return alert("Type the amount and the reason.");
      post({ custId: id, kind: "adjust", amount: amt, note });
      audit("account adjusted", `${a.name} ${amt > 0 ? "+" : "-"}$${money(Math.abs(amt))} ${note}`);
      saveState(); renderCustomers(); openAccount(id);
    };
  }
  function payoutForm(id) {
    const a = info(id);
    openModal(`
      <h3>Pay out store credit to ${esc(a.name)}</h3>
      <p class="hint">They hold ${usd(a.credit)} of store credit. A cash payout comes out of the cash drawer.</p>
      <form class="stack-form" id="outForm">
        <label>Amount<input name="amount" type="number" min="0.01" max="${money(a.credit)}" step="0.01" value="${money(a.credit)}" required></label>
        <label>Paid out by${methodSelect("method")}</label>
        <label id="outRefRow" class="hidden">Cheque number / transfer reference<input name="reference" maxlength="60"></label>
        <div class="modal-actions"><button type="button" class="ghost" id="outBack">Back</button><button class="primary" type="submit">Pay out</button></div>
      </form>`);
    const f = $("outForm");
    $("outBack").onclick = back(id);
    wireRef(f, "outRefRow");
    f.onsubmit = (e) => {
      e.preventDefault();
      const amt = r2(f.elements.amount.value), method = f.elements.method.value, reference = f.elements.reference.value.trim();
      if (!(amt > 0) || amt > a.credit + 0.004) return alert(`The amount must be between $0.01 and ${usd(a.credit)}.`);
      if (["Cheque", "Transfer"].includes(method) && !reference) return alert("Type the cheque number or transfer reference.");
      if (method === "Cash" && !currentShift()) return alert("Open the cash drawer first (Drawer).");
      post({ custId: id, kind: "payout", amount: amt, method, reference });
      audit("credit paid out", `${a.name} $${money(amt)} ${method}`);
      saveState(); renderCustomers(); openAccount(id);
    };
  }

  // ---- statement (prints on letter paper) ----
  function statementForm(id) {
    const a = info(id);
    const from = addDaysStr(todayStr(), -90);
    openModal(`
      <h3>Statement for ${esc(a.name)}</h3>
      <form class="stack-form" id="stForm">
        <label>From<input name="from" type="date" value="${from}" required></label>
        <label>To<input name="to" type="date" value="${todayStr()}" required></label>
        <div class="modal-actions"><button type="button" class="ghost" id="stBack">Back</button><button class="primary" type="submit">Print statement</button></div>
      </form>`);
    $("stBack").onclick = back(id);
    $("stForm").onsubmit = (e) => { e.preventDefault(); printStatement(id, e.target.elements.from.value, e.target.elements.to.value); };
  }
  function printStatement(id, from, to) {
    const a = info(id), c = custOf(id) || {}, st = state.settings || {};
    const es = entriesOf(id).slice().sort((x, y) => (x.at < y.at ? -1 : 1));
    let run = 0;
    es.forEach((e) => { if (sameDay(e.at) < from) run += cents(e.amount); });
    const opening = run / 100;
    const lines = es.filter((e) => sameDay(e.at) >= from && sameDay(e.at) <= to).map((e) => { run += cents(e.amount); return { e, run: run / 100 }; });
    const b = a.buckets;
    els.printRoot.innerHTML = `<article class="quote-doc">
      <div class="q-head"><div><strong class="q-store">${esc(st.legalName || st.storeName || "")}</strong>
        <div>${esc(st.addr1 || "")} ${esc(st.addr2 || "")}</div><div>${esc(st.phone || "")}</div>${st.vatNo ? `<div>VAT no. ${esc(st.vatNo)}</div>` : ""}</div></div>
      <h2>Statement of account</h2>
      <div><strong>${esc(c.name)}</strong>${c.phone ? " · " + esc(c.phone) : ""}</div>
      <div>${esc(when(from + "T12:00:00"))} to ${esc(when(to + "T12:00:00"))}${a.enabled ? ` · ${a.termsDays}-day terms` : ""}</div>
      <table><thead><tr><th>Date</th><th>What</th><th>Detail</th><th style="text-align:right">Amount</th><th style="text-align:right">Balance</th></tr></thead><tbody>
        <tr><td></td><td colspan="3"><em>Opening balance</em></td><td style="text-align:right">${fmtBal(opening)}</td></tr>
        ${lines.map(({ e, run: r }) => `<tr><td>${esc(when(e.at))}</td><td>${esc(KIND[e.kind] || e.kind)}</td><td>${esc([e.sale, e.method, e.reference, e.note].filter(Boolean).join(" · "))}</td><td style="text-align:right">${e.amount < 0 ? "-" : ""}${usd(Math.abs(e.amount))}</td><td style="text-align:right">${fmtBal(r)}</td></tr>`).join("")}
        <tr><td></td><td colspan="3"><strong>Closing balance</strong></td><td style="text-align:right"><strong>${fmtBal(run / 100)}</strong></td></tr>
      </tbody></table>
      ${a.owed ? `<p>Not yet due ${usd(b.current)} · 1-30 days late ${usd(b.d30)} · 31-60 ${usd(b.d60)} · 61-90 ${usd(b.d90)} · over 90 ${usd(b.over90)}</p>` : ""}
      <div class="q-terms">Positive = amount owing to us. A minus (credit) means store credit held for you.</div></article>`;
    document.getElementById("pageStyle").textContent = "@page{size:letter;margin:.5in}";
    document.documentElement.classList.add("sheet-print");
    window.print();
  }
  const fmtBal = (n) => (n < 0 ? `credit ${usd(-n)}` : usd(n));

  // ---- what they bought ----
  function historyView(id) {
    const c = custOf(id) || {};
    const mine = state.sales.filter((s) => s.customerId === id && !s.voided);
    const net = (s) => r2(s.total - (s.returns || []).reduce((a, r) => a + r.refund, 0));
    const spend = r2(mine.reduce((a, s) => a + net(s), 0));
    const items = {};
    mine.forEach((s) => s.items.forEach((i) => { items[i.name] = (items[i.name] || 0) + Number(i.qty); }));
    (mine.flatMap((s) => (s.returns || []))).forEach((r) => r.lines.forEach((l) => { items[l.name] = (items[l.name] || 0) - Number(l.qty); }));
    const top = Object.entries(items).filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const last = mine.length ? mine[mine.length - 1].at : null;
    openModal(`
      <h3>What ${esc(c.name)} bought</h3>
      <div class="report-grid">${cell("Spent (after returns)", usd(spend))}${cell("Visits", mine.length)}${cell("Average sale", usd(mine.length ? r2(spend / mine.length) : 0))}${cell("Last visit", last ? esc(when(last)) : "-")}</div>
      <h4>Most bought</h4>${table(["Item", "Qty"], top.map(([n, q]) => [esc(n), r3(q)]), 1)}
      <h4>Recent sales</h4>${table(["Receipt", "Date", "Paid by", "Total"], mine.slice(-10).reverse().map((s) => [esc(s.receiptNo), esc(when(s.at)), esc(s.tender), usd(s.total)]), 3)}
      <div class="modal-actions"><button type="button" class="ghost" id="hBack">Back</button></div>`);
    $("hBack").onclick = back(id);
  }

  // ---------------------------------------------------------------------------------------------
  // Price levels: the register prices a customer's lines at the level price when they are picked.
  // A price the cashier typed by hand is left alone. The audit log's "price changed" flag compares against the level price.
  // ---------------------------------------------------------------------------------------------
  function levelOfCart() {
    const c = custOf(cart.customerId);
    const id = terms(c).level;
    return id ? levels().find((l) => l.id === id) : null;
  }
  function priceLine(item) {
    if (Math.abs(Number(item.price) - Number(item.listPrice)) > 0.004) return; // typed by hand: leave alone
    if (item.baseList == null) item.baseList = Number(item.listPrice);
    const lv = levelOfCart();
    let p = item.baseList;
    if (lv) {
      p = r2(item.baseList * (1 - lv.pct / 100));
      if (lv.floorCost && Number(item.cost) > 0) p = Math.max(p, Math.min(item.baseList, r2(item.cost)));
    }
    item.price = p; item.listPrice = p;
  }
  function reprice() { cart.items.forEach(priceLine); renderCart(); }

  // ---------------------------------------------------------------------------------------------
  // The Accounts screen (managers): who owes what, and the price levels
  // ---------------------------------------------------------------------------------------------
  function renderAccounts() {
    const root = $("acctsRoot");
    if (!root) return;
    const ids = [...new Set(ledger().map((e) => e.custId))];
    const rows = ids.map((id) => info(id)).filter((a) => a.owed || a.credit).sort((x, y) => y.owed - x.owed);
    const sum = (k) => r2(rows.reduce((t, a) => t + a.buckets[k], 0));
    const owedTotal = r2(rows.reduce((t, a) => t + a.owed, 0)), creditTotal = r2(rows.reduce((t, a) => t + a.credit, 0));
    root.innerHTML = `
      <div class="report-grid">${cell("Customers owe", usd(owedTotal))}${cell("Overdue", `<span class="${sum("d30") + sum("d60") + sum("d90") + sum("over90") ? "low" : ""}">${usd(r2(sum("d30") + sum("d60") + sum("d90") + sum("over90")))}</span>`)}${cell("Store credit held", usd(creditTotal))}</div>
      <h3>Who owes what</h3>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Customer</th><th class="num">Owes</th><th class="num">Not due</th><th class="num">1-30 late</th><th class="num">31-60</th><th class="num">61-90</th><th class="num">Over 90</th><th class="num">Credit</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td>${esc(a.name)}</td><td class="num">${usd(a.owed)}</td><td class="num">${usd(a.buckets.current)}</td><td class="num">${usd(a.buckets.d30)}</td><td class="num">${usd(a.buckets.d60)}</td><td class="num">${usd(a.buckets.d90)}</td><td class="num">${usd(a.buckets.over90)}</td><td class="num">${a.credit ? usd(a.credit) : ""}</td><td><button type="button" class="link-btn" data-acct-cust="${esc(a.id)}">Open</button></td></tr>`).join("") || `<tr><td colspan="9">Nobody owes anything and no store credit is held.</td></tr>`}
      </tbody></table></div>
      <p class="hint">Payments are applied to the oldest charges first. A charge is due its customer's terms after the day it was made. The till does not stop a sale to a customer who is overdue; this list shows them.</p>
      <h3>Price levels</h3>
      <div class="toolbar"><button type="button" class="primary" id="lvAdd">+ Add a price level</button></div>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th class="num">Off list price</th><th>Never below cost</th><th></th></tr></thead><tbody>
      ${levels().map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${esc(l.pct)}%</td><td>${l.floorCost ? "Yes" : "No"}</td><td><button type="button" class="link-btn" data-lv-edit="${esc(l.id)}">Edit</button> <button type="button" class="link-btn danger" data-lv-del="${esc(l.id)}">Remove</button></td></tr>`).join("") || `<tr><td colspan="4">No price levels yet. Example: Contractor, 15% off.</td></tr>`}
      </tbody></table></div>
      <p class="hint">Put a customer on a level in Customers > Account > Account terms. The register then prices their lines at the level price when they are picked.</p>`;
  }
  function levelForm(lv) {
    const l = lv || { id: "P" + Date.now(), name: "", pct: 10, floorCost: true };
    openModal(`
      <h3>${lv ? "Edit price level" : "Add a price level"}</h3>
      <form class="stack-form" id="lvForm">
        <label>Name<input name="name" value="${esc(l.name)}" required placeholder="Contractor"></label>
        <label>Percent off the list price<input name="pct" type="number" min="0" max="90" step="0.1" value="${esc(l.pct)}" required></label>
        <label class="inline"><input name="floor" type="checkbox" ${l.floorCost ? "checked" : ""}> Never price below cost</label>
        <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button><button class="primary" type="submit">Save</button></div>
      </form>`);
    $("modalCancel").onclick = closeModal;
    $("lvForm").onsubmit = (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const rec = { id: l.id, name: f.name.value.trim(), pct: Number(f.pct.value), floorCost: f.floor.checked };
      if (!rec.name || !(rec.pct >= 0 && rec.pct <= 90)) return alert("Type a name and a percent from 0 to 90.");
      const i = levels().findIndex((x) => x.id === rec.id);
      if (i >= 0) levels()[i] = rec; else levels().push(rec);
      audit("price level saved", `${rec.name} ${rec.pct}%`);
      saveState(); closeModal(); renderAccounts();
    };
  }

  // ---- wiring ----
  document.addEventListener("click", (e) => {
    const open = e.target.closest("[data-acct-cust]");
    if (open) return openAccount(open.dataset.acctCust);
    if (e.target.id === "lvAdd") return levelForm(null);
    const ed = e.target.closest("[data-lv-edit]");
    if (ed) return levelForm(levels().find((l) => l.id === ed.dataset.lvEdit));
    const del = e.target.closest("[data-lv-del]");
    if (del) {
      const l = levels().find((x) => x.id === del.dataset.lvDel);
      if (!l) return;
      if (state.customers.some((c) => terms(c).level === l.id)) return alert("Some customers are on this level. Change their account terms first.");
      if (confirm(`Remove the price level "${l.name}"?`)) { state.priceLevels = levels().filter((x) => x !== l); audit("price level removed", l.name); saveState(); renderAccounts(); }
    }
  });

  function balanceCell(id) {
    if (id === "c1") return "";
    const bal = balance(id);
    if (Math.abs(bal) < 0.005) return "";
    return bal > 0 ? `<span class="low">owes ${usd(bal)}</span>` : `credit ${usd(-bal)}`;
  }

  window.Acct = { canCharge, postCharge, onReturn, onVoid, receiptExtra, cashNet, dayTotals, owedAsOf, priceLine, reprice, openAccount, balance, balanceCell, info, renderAccounts };
  window.renderAccounts = renderAccounts;
})();
