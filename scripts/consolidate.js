#!/usr/bin/env node
// Merge duplicate ingredients (same item name) in the LIVE planner, summing quantities where possible.
//
//   node scripts/consolidate.js <base-url>            dry run: show what would merge, writes nothing
//   node scripts/consolidate.js <base-url> --apply    back up the database, then merge
//
// Per group of rows with the same (case-insensitive) item name:
//   qty    summed when every qty is "<number> <same unit>" (e.g. "140 g" + "60 g" -> "200 g");
//          otherwise joined with " + " (e.g. "4 tbsp + 140 g") so nothing is lost
//   when   "early" if any row is early, else "late" if any is late
//   dish   the first row's dish; the other dishes are noted in "shop" as "Also for: ..."
//   shop   unique non-empty notes, joined with "; "
//   bought true only if every row was bought
// The first row is kept and updated; the other rows are deleted (after a full backup).
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const baseArg = args.find(a => !a.startsWith("--"));
if (!baseArg) { console.error("Usage: node scripts/consolidate.js <base-url> [--apply]"); process.exit(2); }
const base = baseArg.replace(/\/+$/, "");

const api = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${url} -> HTTP ${r.status}`);
  return r.json();
};

const FRAC = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3 };
// "140 g" -> {n:140, unit:"g"}; "2" -> {n:2, unit:""}; anything fancier (brackets, "approx.", "or") -> null
function parseQty(s) {
  const m = String(s ?? "").trim().match(/^(\d+(?:\.\d+)?|[½¼¾⅓⅔]|\d+\s*[½¼¾⅓⅔])\s*([a-zA-Z]*)$/);
  if (!m) return null;
  const raw = m[1].replace(/\s+/g, "");
  const n = FRAC[raw] ?? (/[½¼¾⅓⅔]$/.test(raw) ? parseFloat(raw) + FRAC[raw.slice(-1)] : parseFloat(raw));
  return { n, unit: m[2].toLowerCase() };
}
const fmt = n => String(Math.round(n * 100) / 100);

function sumQty(rows) {
  const parsed = rows.map(r => parseQty(r.qty));
  if (parsed.every(p => p && p.unit === parsed[0].unit)) {
    const total = parsed.reduce((a, p) => a + p.n, 0);
    return fmt(total) + (parsed[0].unit ? " " + parsed[0].unit : "");
  }
  const parts = [...new Set(rows.map(r => String(r.qty ?? "").trim()).filter(Boolean))];
  return parts.join(" + ");
}

(async () => {
  const state = await api("GET", "/api/state");
  const dishName = id => (state.dishes.find(d => d.id === id) || {}).name || "-";
  const groups = new Map();
  for (const r of state.ingredients) {
    const k = String(r.item ?? "").trim().toLowerCase();
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }

  const plans = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const [keep, ...drop] = rows;
    const otherDishes = [...new Set(rows.map(r => r.dish).filter(d => d && d !== keep.dish))];
    const notes = [...new Set(rows.map(r => String(r.shop ?? "").trim()).filter(Boolean))];
    if (otherDishes.length) notes.push("Also for: " + otherDishes.map(dishName).join(", "));
    const merged = {
      qty: sumQty(rows),
      when: rows.some(r => r.when === "early") ? "early" : rows.some(r => r.when === "late") ? "late" : "",
      shop: notes.join("; "),
      bought: rows.every(r => r.bought),
    };
    plans.push({ keep, drop, merged, rows });
  }

  console.log(`\nTarget: ${base}  (${state.ingredients.length} ingredients, ${plans.length} duplicate groups)\n`);
  if (!plans.length) { console.log("Nothing to consolidate."); return; }
  for (const p of plans) {
    console.log(`${p.keep.item}  (${p.rows.length} rows -> 1)`);
    p.rows.forEach(r => console.log(`    was: ${(r.qty || "-").padEnd(28)} ${(r.when || "-").padEnd(6)} ${dishName(r.dish)}${r.bought ? "  [bought]" : ""}`));
    console.log(`    now: ${(p.merged.qty || "-").padEnd(28)} ${(p.merged.when || "-").padEnd(6)} ${dishName(p.keep.dish)}${p.merged.shop ? "  | " + p.merged.shop : ""}${p.merged.bought ? "  [bought]" : ""}\n`);
  }
  if (!apply) { console.log("DRY RUN: nothing written. Re-run with --apply to merge."); return; }

  const backup = path.resolve(`planner-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(backup, JSON.stringify(await api("GET", "/api/export"), null, 2));
  console.log(`Backup saved: ${backup}`);
  for (const p of plans) {
    await api("PATCH", `/api/ingredients/${p.keep.id}`, p.merged);
    for (const d of p.drop) await api("DELETE", `/api/ingredients/${d.id}`);
  }
  const after = await api("GET", "/api/state");
  console.log(`Done. ${state.ingredients.length} -> ${after.ingredients.length} ingredients.`);
})().catch(e => { console.error("Failed:", e.message); process.exit(1); });
