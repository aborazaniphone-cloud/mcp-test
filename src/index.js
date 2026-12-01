// صندوق الطلبات — تجربة MCP مستقلة
// Claude  ->  /mcp (سيرفر MCP)  ->  مخزن الطلبات  <-  صفحة الجوال (/)

import { DurableObject } from "cloudflare:workers";

// ───────────── مخزن الطلبات (Durable Object) ─────────────
export class OrdersStore extends DurableObject {
  async all() {
    return (await this.ctx.storage.get("orders")) || [];
  }
  async save(list) {
    await this.ctx.storage.put("orders", list);
  }
  async add(o) {
    const list = await this.all();
    const id = ((await this.ctx.storage.get("lastId")) || 1000) + 1;
    await this.ctx.storage.put("lastId", id);
    const order = {
      id,
      customer: String(o.customer || "").trim(),
      phone: String(o.phone || "").trim(),
      item: String(o.item || "").trim(),
      amount: Number(o.amount) || 0,
      notes: String(o.notes || "").trim(),
      status: "new",
      createdAt: new Date().toISOString(),
      doneAt: null,
    };
    list.push(order);
    await this.save(list);
    return order;
  }
  async markDone(id) {
    const list = await this.all();
    const o = list.find((x) => x.id === Number(id));
    if (!o) return null;
    o.status = "done";
    o.doneAt = new Date().toISOString();
    await this.save(list);
    return o;
  }
  async remove(id) {
    const list = await this.all();
    const next = list.filter((x) => x.id !== Number(id));
    await this.save(next);
    return next.length !== list.length;
  }
}

// ───────────── أدوات MCP ─────────────
const TOOLS = [
  {
    name: "send_order",
    description:
      "يرسل طلب زبون جديد إلى صندوق الطلبات فيظهر فورًا في صفحة الجوال. استخرج البيانات من رسالة الزبون (ولو كانت عشوائية) قبل الإرسال. أرسل كل طلب باستدعاء مستقل.",
    inputSchema: {
      type: "object",
      properties: {
        customer: { type: "string", description: "اسم الزبون" },
        phone: { type: "string", description: "رقم جوال الزبون" },
        item: { type: "string", description: "الصنف والكمية، مثل: كلمنتان ربع كيلو" },
        amount: { type: "number", description: "المبلغ بالريال" },
        notes: { type: "string", description: "ملاحظات اختيارية: الدفع، الشحن، العنوان…" },
      },
      required: ["customer", "item"],
    },
  },
  {
    name: "list_orders",
    description: "يعرض الطلبات في الصندوق. status: new = الجديدة (لم تُنفَّذ)، done = المنفَّذة، all = الكل.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["new", "done", "all"], description: "الافتراضي all" },
      },
    },
  },
  {
    name: "order_status",
    description: "يعرض حالة طلب برقمه، أو طلبات زبون باسمه أو جواله.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "رقم الطلب" },
        query: { type: "string", description: "اسم الزبون أو جزء منه، أو رقم جواله" },
      },
    },
  },
];

const statusAr = (s) => (s === "done" ? "تم التنفيذ ✅" : "جديد ⏳");
const fmt = (o) =>
  `#${o.id} | ${o.customer}${o.phone ? " | " + o.phone : ""} | ${o.item}` +
  `${o.amount ? " | " + o.amount + " ريال" : ""}${o.notes ? " | " + o.notes : ""} | ${statusAr(o.status)}`;

async function callTool(store, name, args = {}) {
  if (name === "send_order") {
    const o = await store.add(args);
    return `تم إرسال الطلب إلى الجوال:\n${fmt(o)}`;
  }
  if (name === "list_orders") {
    const st = args.status || "all";
    let list = await store.all();
    if (st !== "all") list = list.filter((o) => o.status === st);
    if (!list.length) return "لا توجد طلبات.";
    return `عدد الطلبات: ${list.length}\n` + list.map(fmt).join("\n");
  }
  if (name === "order_status") {
    const list = await store.all();
    let found = [];
    if (args.id) found = list.filter((o) => o.id === Number(args.id));
    else if (args.query) {
      const q = String(args.query).trim();
      found = list.filter((o) => o.customer.includes(q) || o.phone.includes(q));
    }
    if (!found.length) return "ما لقيت طلب بهذا الرقم أو الاسم.";
    return found.map(fmt).join("\n");
  }
  throw new Error("أداة غير معروفة: " + name);
}

// ───────────── بروتوكول MCP (JSON-RPC عبر HTTP) ─────────────
async function handleRpc(msg, store) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  if (id === undefined || id === null) return null; // إشعار، لا يحتاج رد

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "صندوق الطلبات", version: "1.0.0" },
        instructions:
          "هذا صندوق طلبات تجريبي. عندما يلصق المستخدم رسائل زبائن، استخرج الاسم والجوال والصنف والمبلغ وأرسل كل طلب بـ send_order.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      try {
        const text = await callTool(store, params?.name, params?.arguments || {});
        return reply({ content: [{ type: "text", text }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: "خطأ: " + e.message }], isError: true });
      }
    default:
      return fail(-32601, "Method not found: " + method);
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const store = env.STORE.get(env.STORE.idFromName("main"));

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    // سيرفر MCP
    if (url.pathname === "/mcp") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: CORS });
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
      }
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map((m) => handleRpc(m, store)))).filter(Boolean);
        return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
      }
      const res = await handleRpc(body, store);
      return res ? json(res) : new Response(null, { status: 202, headers: CORS });
    }

    // واجهة الصفحة
    if (url.pathname === "/api/orders" && request.method === "GET") {
      return json(await store.all());
    }
    let m = url.pathname.match(/^\/api\/orders\/(\d+)\/done$/);
    if (m && request.method === "POST") {
      const o = await store.markDone(m[1]);
      return o ? json(o) : json({ error: "not found" }, 404);
    }
    m = url.pathname.match(/^\/api\/orders\/(\d+)$/);
    if (m && request.method === "DELETE") {
      return json({ ok: await store.remove(m[1]) });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
};

// ───────────── صفحة الجوال ─────────────
const PAGE = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>صندوق الطلبات</title>
<style>
  :root { --bg:#f6f1ea; --card:#fff; --ink:#2b2118; --muted:#8a7a6a; --brand:#6b3f1f; --ok:#2f7d4f; --line:#e6dccf; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif; background:var(--bg); color:var(--ink); }
  header { position:sticky; top:0; background:var(--brand); color:#fff; padding:16px; display:flex; justify-content:space-between; align-items:center; }
  header h1 { margin:0; font-size:20px; }
  .live { font-size:12px; opacity:.85; display:flex; align-items:center; gap:6px; }
  .dot { width:8px; height:8px; border-radius:50%; background:#7CFC9A; animation:p 1.5s infinite; }
  @keyframes p { 50% { opacity:.3; } }
  .tabs { display:flex; gap:8px; padding:12px 16px 0; }
  .tab { flex:1; padding:10px; border:1px solid var(--line); background:var(--card); border-radius:10px; font-size:15px; }
  .tab.on { background:var(--ink); color:#fff; border-color:var(--ink); }
  main { padding:12px 16px 40px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:14px; margin-bottom:12px; }
  .card.fresh { animation:f 1.2s ease; }
  @keyframes f { from { background:#ffe9b8; } }
  .row { display:flex; justify-content:space-between; align-items:center; }
  .id { color:var(--muted); font-size:13px; }
  .name { font-size:18px; font-weight:700; margin:4px 0; }
  .item { font-size:16px; }
  .meta { color:var(--muted); font-size:14px; margin-top:6px; }
  .amt { font-weight:700; color:var(--brand); }
  .btns { display:flex; gap:8px; margin-top:12px; }
  button.done { flex:1; background:var(--ok); color:#fff; border:0; border-radius:10px; padding:12px; font-size:16px; }
  button.del { background:none; border:1px solid var(--line); border-radius:10px; padding:12px 14px; color:var(--muted); }
  .badge { font-size:13px; padding:3px 8px; border-radius:20px; background:#e7f4ec; color:var(--ok); }
  .empty { text-align:center; color:var(--muted); padding:40px 0; }
</style>
</head>
<body>
<header><h1>📦 صندوق الطلبات</h1><span class="live"><span class="dot"></span>مباشر</span></header>
<div class="tabs">
  <button class="tab on" data-t="new">جديدة <span id="cn"></span></button>
  <button class="tab" data-t="done">منفَّذة <span id="cd"></span></button>
</div>
<main id="list"></main>
<script>
let tab = "new", seen = new Set(), first = true;
document.querySelectorAll(".tab").forEach(b => b.onclick = () => {
  tab = b.dataset.t;
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("on", x === b));
  load();
});
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const t = iso => iso ? new Date(iso).toLocaleTimeString("ar-SA", {hour:"2-digit", minute:"2-digit"}) : "";
async function load() {
  try {
    const all = await (await fetch("/api/orders", {cache:"no-store"})).json();
    const nw = all.filter(o => o.status === "new"), dn = all.filter(o => o.status === "done");
    document.getElementById("cn").textContent = nw.length ? "(" + nw.length + ")" : "";
    document.getElementById("cd").textContent = dn.length ? "(" + dn.length + ")" : "";
    const list = (tab === "new" ? nw : dn).slice().reverse();
    const el = document.getElementById("list");
    if (!list.length) { el.innerHTML = '<div class="empty">' + (tab === "new" ? "ما فيه طلبات جديدة…<br>أرسل طلب من Claude وبيطلع هنا" : "ما فيه طلبات منفَّذة") + '</div>'; }
    else el.innerHTML = list.map(o => {
      const fresh = !first && !seen.has(o.id) ? " fresh" : "";
      return '<div class="card' + fresh + '">' +
        '<div class="row"><span class="id">#' + o.id + ' · ' + t(o.createdAt) + '</span>' +
        (o.status === "done" ? '<span class="badge">تم ✅ ' + t(o.doneAt) + '</span>' : '') + '</div>' +
        '<div class="name">' + esc(o.customer) + '</div>' +
        '<div class="item">' + esc(o.item) + (o.amount ? ' — <span class="amt">' + o.amount + ' ريال</span>' : '') + '</div>' +
        (o.phone || o.notes ? '<div class="meta">' + esc(o.phone) + (o.phone && o.notes ? ' · ' : '') + esc(o.notes) + '</div>' : '') +
        '<div class="btns">' +
          (o.status === "new" ? '<button class="done" onclick="done(' + o.id + ')">تم التنفيذ ✓</button>' : '') +
          '<button class="del" onclick="del(' + o.id + ')">حذف</button>' +
        '</div></div>';
    }).join("");
    all.forEach(o => seen.add(o.id)); first = false;
  } catch (e) {}
}
async function done(id) { await fetch("/api/orders/" + id + "/done", {method:"POST"}); load(); }
async function del(id) { await fetch("/api/orders/" + id, {method:"DELETE"}); load(); }
load(); setInterval(load, 3000);
</script>
</body>
</html>`;
