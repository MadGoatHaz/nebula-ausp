#!/bin/bash
set -e
TMPDB="/tmp/kilo/nebula_live_$$.db"
PORT=3199
echo "=== booting server with temp DB $TMPDB on port $PORT ==="
DB_PATH="$TMPDB" PORT=$PORT node -e '
  import("./server.js").then(async ({createApp}) => {
    const {app, db} = await createApp(process.env.DB_PATH);
    app.listen(process.env.PORT, () => console.log("listening", process.env.PORT));
  });
' > work/scratch/live_smoke.log 2>&1 &
SRV=$!
sleep 2

echo "=== GET /leaderboard (gzip) — headers ==="
curl -s -D - -o /dev/null -H "Accept-Encoding: gzip" "http://localhost:$PORT/leaderboard" | grep -iE "HTTP/|cache-control|etag|content-encoding|vary"

echo "=== GET /leaderboard/stats — headers ==="
curl -s -D - -o /dev/null "http://localhost:$PORT/leaderboard/stats" | grep -iE "HTTP/|cache-control|etag"

echo "=== POST /leaderboard — no-store + rank ==="
curl -s -D - -o /dev/null -X POST -H "Content-Type: application/json" \
  -d '{"name":"LiveSmoke","score":7777,"system":{"gpu":"RTX","cpuCores":8,"os":"Linux"}}' \
  "http://localhost:$PORT/leaderboard" | grep -iE "HTTP/|cache-control"
echo "POST body:"
curl -s -X POST -H "Content-Type: application/json" \
  -d '{"name":"LiveSmoke2","score":1234,"system":{"gpu":"RTX","cpuCores":8,"os":"Linux"}}' \
  "http://localhost:$PORT/leaderboard"

echo ""
echo "=== WAL sidecar files created? ==="
ls -la "${TMPDB}-wal" "${TMPDB}-shm" 2>&1 | sed 's/^/  /'
echo "journal_mode of live DB:"
node -e 'import("sqlite3").then(async (m)=>{const db=new m.Database(process.env.TMPDB);db.get("PRAGMA journal_mode",(e,r)=>{console.log("  ",r);db.close();});});' TMPDB="$TMPDB" 2>/dev/null || echo "  (check via sqlite3 CLI unavailable)"

echo "=== 304 conditional ==="
ETAG=$(curl -s -D - -o /dev/null "http://localhost:$PORT/leaderboard" | grep -i etag | sed 's/ETag: //I' | tr -d '\r')
echo "  etag=$ETAG"
curl -s -o /dev/null -w "  conditional status: %{http_code}\n" -H "If-None-Match: $ETAG" "http://localhost:$PORT/leaderboard"

kill $SRV 2>/dev/null
rm -f "$TMPDB" "${TMPDB}-wal" "${TMPDB}-shm"
echo "=== DONE ==="
