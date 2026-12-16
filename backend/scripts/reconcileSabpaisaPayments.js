/*
 * Reconcile our subscriptions with a SabPaisa transactions export.
 *
 *   node scripts/reconcileSabpaisaPayments.js <export.xlsx|export.csv>          (dry run, no writes)
 *   node scripts/reconcileSabpaisaPayments.js <export.xlsx|export.csv> --apply  (fix the database)
 *
 * For every SUCCESS row in the export:
 *   - money taken but no subscription (webhook missed or rejected)
 *       -> activate it the same way the webhook does (extends current access)
 *   - subscription counted on a different day than SabPaisa (late bank confirmation)
 *       -> move its createdAt to the SabPaisa payment date
 * Rows that SabPaisa has but our database does not are only reported.
 */
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const PaymentTransaction = require("../models/paymentTransaction.model");
const Subscription = require("../models/subscription.model");
const { activateSubscription, getPaymentDate } = require("../controllers/payment.controller");

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istDay = (date) => new Date(new Date(date).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

// ---------- export readers (no extra dependencies) ----------
const decodeXml = (s) => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

const unzip = (buf) => {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .xlsx file");
  const files = {};
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n -= 1) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const local = buf.readUInt32LE(p + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
    p += 46 + skip;
  }
  return files;
};

const readXlsx = (file) => {
  const files = unzip(fs.readFileSync(file));
  const shared = [];
  const ss = files["xl/sharedStrings.xml"]?.toString("utf8") || "";
  for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push(decodeXml((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, "")).join("")));
  }
  const sheet = files["xl/worksheets/sheet1.xml"]?.toString("utf8");
  if (!sheet) throw new Error("sheet1 not found in workbook");
  const colIndex = (ref) => [...ref.replace(/\d+/g, "")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const rows = [];
  for (const row of sheet.match(/<row[^>]*>[\s\S]*?<\/row>/g) || []) {
    const cells = [];
    for (const c of row.match(/<c [^>]*?(\/>|>[\s\S]*?<\/c>)/g) || []) {
      const ref = /r="([A-Z]+\d+)"/.exec(c)?.[1];
      const type = /t="([^"]+)"/.exec(c)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(c)?.[1];
      let value = null;
      if (type === "s" && v !== undefined) value = shared[Number(v)];
      else if (type === "inlineStr") value = decodeXml((c.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, "")).join(""));
      else if (v !== undefined) value = decodeXml(v);
      if (ref) cells[colIndex(ref)] = value;
    }
    rows.push(cells);
  }
  return rows;
};

const readCsv = (file) => fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
  const out = []; let cur = ""; let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted && ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
});

const readExport = (file) => {
  const rows = path.extname(file).toLowerCase() === ".csv" ? readCsv(file) : readXlsx(file);
  const header = (rows.shift() || []).map((h) => String(h || "").trim());
  for (const col of ["txn_id", "client_txn_id", "status", "paid_amount", "trans_date"]) {
    if (!header.includes(col)) throw new Error(`Column "${col}" missing from export`);
  }
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? null])));
};

// ---------- reconciliation ----------
const main = async () => {
  const file = process.argv[2];
  const apply = process.argv.includes("--apply");
  if (!file) throw new Error("Usage: node scripts/reconcileSabpaisaPayments.js <export.xlsx|csv> [--apply]");

  const success = readExport(file).filter((r) => String(r.status).toUpperCase() === "SUCCESS");
  console.log(`${success.length} SUCCESS rows, total ₹${success.reduce((s, r) => s + Number(r.paid_amount || 0), 0)}`);
  console.log(apply ? "MODE: APPLY (writing to the database)" : "MODE: DRY RUN (no writes; add --apply to fix)");

  await connectDB();
  const ids = success.map((r) => r.client_txn_id);
  const [txs, subs] = await Promise.all([
    PaymentTransaction.find({ merchantTxnId: { $in: ids } }),
    Subscription.find({ subscriptionId: { $in: ids } }),
  ]);
  const txById = new Map(txs.map((t) => [t.merchantTxnId, t]));
  const subById = new Map(subs.map((s) => [s.subscriptionId, s]));

  const report = { ok: 0, activated: [], redated: [], unknown: [], failed: [] };
  // Oldest first, so extensions stack in the order customers paid
  success.sort((a, b) => String(a.trans_date).localeCompare(String(b.trans_date)));

  for (const row of success) {
    const tx = txById.get(row.client_txn_id);
    if (!tx) { report.unknown.push(row.client_txn_id); continue; }
    const gatewayPayload = { txn_id: row.txn_id, status: "SUCCESS", source: "reconciliation", bank_txn_id: row.bank_txn_id, paid_amount: row.paid_amount, trans_date: row.trans_date };
    const paymentDate = getPaymentDate(tx, gatewayPayload);
    const sub = subById.get(row.client_txn_id);

    if (!sub) {
      report.activated.push(`${row.client_txn_id} ₹${row.paid_amount} paid ${row.trans_date}`);
      if (apply) {
        try { await activateSubscription(tx, gatewayPayload); }
        catch (err) { report.failed.push(`${row.client_txn_id}: ${err.message}`); }
      }
    } else if (istDay(sub.createdAt) !== istDay(paymentDate)) {
      report.redated.push(`${row.client_txn_id} ₹${row.paid_amount}: ${istDay(sub.createdAt)} -> ${istDay(paymentDate)}`);
      if (apply) await Subscription.updateOne({ _id: sub._id }, { $set: { createdAt: paymentDate } }, { timestamps: false, overwriteImmutable: true });
    } else {
      report.ok += 1;
    }
  }

  console.log(`\nAlready correct: ${report.ok}`);
  console.log(`Paid but no subscription -> ${apply ? "activated" : "would activate"}: ${report.activated.length}`);
  report.activated.forEach((l) => console.log("  " + l));
  console.log(`Counted on the wrong day -> ${apply ? "moved" : "would move"}: ${report.redated.length}`);
  report.redated.forEach((l) => console.log("  " + l));
  if (report.unknown.length) console.log(`Not in our database (check manually): ${report.unknown.length}\n  ${report.unknown.join("\n  ")}`);
  if (report.failed.length) console.log(`FAILED: ${report.failed.length}\n  ${report.failed.join("\n  ")}`);
};

main()
  .catch((err) => { console.error("Reconcile error:", err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
