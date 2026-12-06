import { initializeDatabase, insertScore, getTopScores, getScoreById, getStatistics, getRankForScore, invalidateStatsCache } from "../../src/core/database.js";
import os from "os";
import path from "path";
import fs from "fs";

const tmp = path.join(os.tmpdir(), `db_opt_smoke_${process.pid}.db`);
const db = await initializeDatabase(tmp);

// 1. WAL mode on file DB
const jm = await db.get("PRAGMA journal_mode");
const sync = await db.get("PRAGMA synchronous");
console.log("journal_mode:", jm.journal_mode, "(expect wal)");
console.log("synchronous:", sync.synchronous, "(expect 1 = NORMAL)");

const fx = (o={}) => ({ name:"T", score:100, date:"2026-01-01", system:{gpu:"G",cpuCores:8,os:"O"}, ...o });

// 2. ranks (no ties)
await insertScore(db, fx({name:"low",score:100}));
await insertScore(db, fx({name:"high",score:300}));
await insertScore(db, fx({name:"mid",score:200}));
let top = await getTopScores(db);
console.log("top ranks:", top.map(r=>`${r.name}:${r.rank}`).join(","), "(expect high:1,mid:2,low:3)");

// 3. F1 fix: getScoreById true global rank
const lowId = (await getTopScores(db,3)).find(r=>r.name==="low").id;
const byId = await getScoreById(db, lowId);
console.log("getScoreById(low).rank:", byId.rank, "(expect 3 — F1 fix, was 1)");

// 4. ties share rank
await insertScore(db, fx({name:"tieA",score:300}));
top = await getTopScores(db,5);
console.log("tie ranks:", top.map(r=>`${r.name}:${r.rank}`).join(","), "(expect high:1,tieA:1,mid:3)");

// 5. getRankForScore standalone
console.log("getRankForScore(200):", await getRankForScore(db,200), "(expect 3)");
console.log("getRankForScore(null):", await getRankForScore(db,null), "(expect 1)");

// 6. stats cache + invalidation
const s1 = await getStatistics(db);
console.log("stats totalScores:", s1.totalScores, "(expect 4)");
// second call should be cached (same object identity via cache)
const s2 = await getStatistics(db);
console.log("cache hit (s1===s2):", s1===s2, "(expect true)");
await insertScore(db, fx({name:"new",score:50})); // invalidates
const s3 = await getStatistics(db);
console.log("after insert totalScores:", s3.totalScores, "(expect 5)");
console.log("cache invalidated (s3!==s1):", s3!==s1, "(expect true)");

// 7. in-memory WAL is a no-op (journal_mode stays 'memory')
const mem = await initializeDatabase(":memory:");
const memJm = await mem.get("PRAGMA journal_mode");
console.log("in-memory journal_mode:", memJm.journal_mode, "(expect memory — WAL no-op)");

await db.close(); await mem.close();
fs.rmSync(tmp, {force:true});
console.log("DONE");
