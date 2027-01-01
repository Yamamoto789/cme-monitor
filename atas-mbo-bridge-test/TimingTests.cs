// Offline checks for the trade timing rows and the order book image. Synthetic values only: no chart
// or feed. The book checks use a private socket under a temporary home, never the gateway's.
// Run with a bridge DLL path to check that build instead of the source compiled in here.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Threading;
using ATAS.Indicators;
using CmeMonitor;

const long Us = TimeSpan.TicksPerMicrosecond, Ms = TimeSpan.TicksPerMillisecond, Sec = TimeSpan.TicksPerSecond;
const BindingFlags Any = BindingFlags.Instance | BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public;
int failed = 0, passed = 0;
void Check(bool ok, string what)
{
    if (ok) passed++; else failed++;
    Console.WriteLine((ok ? "ok    " : "FAIL  ") + what);
}
long Unix(DateTime utc) => (utc.Ticks - DateTime.UnixEpoch.Ticks) / Us;

Check(!AtasMboBridge.NeedsSnapshot(1000, 3999), "normal heartbeat keeps the current snapshot");
Check(AtasMboBridge.NeedsSnapshot(1000, 4000) && AtasMboBridge.NeedsSnapshot(1000, 3601000),
    "timeout and sleep require a new snapshot");
Check(AtasMboBridge.NeedsSnapshot(1000, 999), "wall clock rollback discards pending deltas");

// Source time
var utc = new DateTime(2026, 12, 31, 14, 30, 0, DateTimeKind.Utc).AddTicks(1234567);
var at = Unix(utc) + 40_000;
long Source(DateTime t) => AtasMboBridge.SourceUs(t, at);
Check(Source(utc) == 1798727400123456, "UTC value keeps microseconds");
Check(Source(utc.ToLocalTime()) == Unix(utc), "Local value converts to the same instant (" + TimeZoneInfo.Local.Id + ")");
var plain = DateTime.SpecifyKind(utc, DateTimeKind.Unspecified);
Check(Source(plain) == Unix(utc), "Unspecified value that matches UTC now is used");
Check(new[] { -360, -300, -30, -15, 15, 30, 60, 345, 660 }.All(m => Source(plain.AddMinutes(m)) == 0 &&
    Source(utc.AddMinutes(m)) == 0), "every other zone offset is unknown, even if labelled UTC");
Check(Source(utc.AddSeconds(-9)) != 0 && Source(utc.AddSeconds(-11)) == 0 && Source(utc.AddSeconds(11)) == 0,
    "values more than 10 s away are unknown");
Check(Source(utc.AddMilliseconds(90)) == at + 50_000, "source slightly ahead of the local clock is kept");
Check(new[] { default, DateTime.MaxValue, DateTime.MinValue.ToLocalTime() }.All(t => Source(t) == 0), "empty and extreme values are unknown");

// Receive clock with simulated readings, in 100 ns ticks
var start = utc.Ticks;
var c = new ReceiveClock();
Check(c.Map(5 * Sec, start) == start, "first reading anchors to UTC");
Check(c.Map(5 * Sec + 25, null) == start + 25 && c.Map(5 * Sec + 7 * Ms, start + 7 * Ms + 900 * Us) == start + 7 * Ms,
    "gaps follow the monotonic clock, not wall noise");
foreach (var ppm in new[] { -50, 50 })
{
    c = new ReceiveClock();
    long last = 0, worst = 0, gap = 0, now = 0;
    bool rises = true;
    var random = new Random(7);
    for (long previous = 0; now < 3600 * Sec; previous = now, now += random.Next(1, (int)(20 * Ms)))
    {
        var wall = start + now + now * ppm / 1_000_000;
        var time = c.Map(now, random.Next(50) == 0 ? null : wall + random.Next(0, (int)(20 * Us)));
        rises &= last == 0 || time >= last;
        if (last != 0) gap = Math.Max(gap, Math.Abs(time - last - (now - previous)));
        worst = Math.Max(worst, Math.Abs(time - wall));
        last = time;
    }
    Check(rises && worst < 200 * Us && gap < 2 * Us, $"1 h at {ppm} ppm: ordered, off by {worst / Us} us, gap error {gap / 10.0} us");
}
c = new ReceiveClock();
c.Map(0, start);
Check(c.Map(Ms, start + 3600 * Sec) == start + 3600 * Sec, "wake from sleep returns to the wall clock at once");
Check(c.Map(2 * Ms, start) == start, "wall clock set back is followed");
Check(c.Map(3 * Ms, null) == start + Ms, "unusable wall sample keeps monotonic time");

// Real clocks
c = new ReceiveClock();
var reads = new long[200_000];
long before = Unix(DateTime.UtcNow);
for (var i = 0; i < reads.Length; i++) reads[i] = c.UnixUs();
long after = Unix(DateTime.UtcNow);
Check(reads.Zip(reads.Skip(1)).All(p => p.Second >= p.First), "live reads never go back");
Check(reads[0] >= before - 1 && Math.Abs(reads[^1] - after) < 2000,
    $"live reads match UTC, {reads.Distinct().Count()} distinct us, {(after - before) * 1000.0 / reads.Length:F0} ns each");

// Callback rows, through the real ATAS base class
var type = args.Length == 0 ? typeof(AtasMboBridge)
    : AssemblyLoadContext.Default.LoadFromAssemblyPath(Path.GetFullPath(args[0])).GetType("CmeMonitor.AtasMboBridge", true)!;
Console.WriteLine("bridge " + (args.Length == 0 ? "from source" : type.Assembly.Location));
var bridge = Activator.CreateInstance(type)!;
var field = type.GetField("pending", Any)!;
var gate = type.GetField("gate", Any)!.GetValue(bridge)!;
var callback = type.GetMethod("OnNewTrade", Any, [typeof(MarketDataArg)])!.CreateDelegate<Action<MarketDataArg>>(bridge);
IList Fresh() { var list = (IList)Activator.CreateInstance(field.FieldType)!; field.SetValue(bridge, list); return list; }
byte[] Wire(IList batch)
{
    var stream = new MemoryStream();
    type.GetMethod("Send", Any)!.Invoke(null, [new BinaryWriter(stream), 7L, batch]);
    return stream.ToArray();
}
long[][] Rows(IList batch) => Wire(batch).Chunk(8).Skip(2).Select(b => BitConverter.ToInt64(b)).Chunk(6).ToArray();
// Verify the exact depth prefix consumed by the Rust CME3 parser.
MarketDataArg DomLevel(bool bid, decimal p, decimal qty) => new()
    { DataType = bid ? MarketDataType.Bid : MarketDataType.Ask, Price = p, Volume = qty };
IList Depth(IEnumerable<MarketDataArg> data,long last=990,long capture=1000) =>
    (IList)type.GetMethod("DepthRows", Any)!.Invoke(null, [data,last,capture])!;
var levels = new[] {DomLevel(false,100.25m,2), DomLevel(true,100,3)};
var depthBatch=Depth(levels);
var prefix=Rows(depthBatch);
Check(prefix.Length==3 && prefix[0].SequenceEqual(new long[]{23,2,0,0,990,1000})
    && prefix[1].SequenceEqual(new long[]{21,0,400,3,0,0}) && prefix[2].SequenceEqual(new long[]{22,0,401,2,0,0}),
    "CME3 DOM prefix matches Rust fixture, prices in quarter ticks");
var big=Rows(Depth(Enumerable.Range(0,230).SelectMany(i=>new[]{DomLevel(true,100-i*.25m,1),DomLevel(false,100.25m+i*.25m,1)}).Reverse()));
Check(big.Length==401 && big[1][2]==400 && big[200][2]==201 && big[201][2]==401 && big[400][2]==600,"best 200 per side in price order");
bool Rejected(Action run) {
    try {run();return false;} catch(TargetInvocationException e) when (e.InnerException is InvalidDataException){return true;}
}
Check(Rejected(()=>Depth(levels,0)) && Rejected(()=>Depth(levels,1001)),
    "CME3 never substitutes timer ticks");
bool Omitted(IEnumerable<MarketDataArg> data) {
    try { return Depth(data) == null; }
    catch(TargetInvocationException e) when (e.InnerException is InvalidDataException) { return true; }
}
Check(Omitted(levels.Take(1)) && Omitted(new[]{levels[0],DomLevel(true,101,3)}),
    "CME3 never publishes incomplete or crossed depth");
MarketDataArg Trade(TradeDirection side, long passive, DateTime time) => new()
{
    Direction = side, Price = 25000.25m, Volume = 3, Time = time, ExchangeOrderId = passive, AggressorExchangeOrderId = 88
};

field.SetValue(bridge, null);
callback(Trade(TradeDirection.Buy, 1, DateTime.UtcNow));
Check(field.GetValue(bridge) == null, "no rows before a connection");
var rows = Fresh();
var low = Unix(DateTime.UtcNow);
var sent = DateTime.UtcNow.AddMilliseconds(-35);
callback(Trade(TradeDirection.Buy, 71, sent));
callback(Trade(TradeDirection.Sell, 72, sent.ToLocalTime()));
callback(Trade(TradeDirection.Between, 73, sent.AddHours(-6)));
var high = Unix(DateTime.UtcNow);
var r = Rows(rows);
Check(r.Length == 6 && r.Select(x => x[0]).SequenceEqual(new long[] { 20, 3, 20, 4, 20, 5 }), "each trade row directly follows its kind 20 row");
Check(new[] { 1, 3, 5 }.All(i => r[i].AsSpan(1, 4).SequenceEqual(new long[] { 71 + i / 2, 100001, 3, 88 })), "trade rows keep id, price, size and aggressor");
Check(new[] { 0, 2, 4 }.All(i => r[i][3] == 0 && r[i][4] == 0 && r[i][5] == r[i + 1][5]), "timing rows carry no ids and share the trade row time");
Check(r[0][1] == Unix(sent) && r[2][1] == Unix(sent) && r[4][1] == 0, "source time is set, or 0 when the zone is wrong");
Check(new[] { 0, 2, 4 }.All(i => r[i][2] >= low - 2000 && r[i][2] <= high + 2000 && r[i][2] / 1000 == r[i][5]), "receive time is UTC microseconds");
var wire = Wire(rows);
Check(wire.Length == 16 + 6 * 48 && BitConverter.ToInt64(wire) == 7 && BitConverter.ToInt64(wire, 8) == 6, "batch header counts both rows, 48 bytes each");

foreach (var (count, kept) in new[] { (99_998, true), (99_999, false) })
{
    rows = Fresh();
    var row = Activator.CreateInstance(field.FieldType.GenericTypeArguments[0])!;
    for (var i = 0; i < count; i++) rows.Add(row);
    callback(Trade(TradeDirection.Buy, 1, DateTime.UtcNow));
    Check(kept ? rows.Count == 100_000 && field.GetValue(bridge) == rows : field.GetValue(bridge) == null && rows.Count == count,
        $"{count} queued rows: " + (kept ? "pair fits the limit" : "re-image, no half pair"));
}

// Swap batches the way Pump does while two callbacks run
Fresh();
var batches = new List<IList>();
var threads = new[] { 1L, 2L }.Select(id => new Thread(() =>
{
    for (var i = 0; i < 50_000; i++) callback(Trade(TradeDirection.Buy, id, DateTime.UtcNow));
})).ToArray();
foreach (var t in threads) t.Start();
while (threads.Any(t => t.IsAlive))
{
    lock (gate) { var full = (IList?)field.GetValue(bridge); if (full != null) batches.Add(full); Fresh(); }
    Thread.Sleep(1);
}
batches.Add((IList)field.GetValue(bridge)!);
var all = batches.Where(b => b.Count > 0).Select(Rows).ToList();
Check(all.All(b => b.Length % 2 == 0 && b.Chunk(2).All(p => p[0][0] == 20 && p[1][0] == 3 && p[0][2] / 1000 == p[1][5])) && all.Sum(b => b.Length) == 200_000,
    $"100000 concurrent trades stay paired in {all.Count} batches");
var order = all.SelectMany(b => b).Where(x => x[0] == 20).Select(x => x[2]).ToArray();
Check(order.Zip(order.Skip(1)).All(p => p.Second >= p.First), "receive times follow row order");

if (args.Length == 0) BookTests.Rules(Check);
await BookTests.Stream(type, Check);

Console.WriteLine($"{passed} passed, {failed} failed");
return failed == 0 ? 0 : 1;

static class AtasBundle
{
    // Main itself needs ATAS types, so this must run before it.
    [ModuleInitializer]
    internal static void Resolve() => AssemblyLoadContext.Default.Resolving += (context, name) =>
    {
        var file = Path.Combine("/Applications/ATAS X.app/Contents/MonoBundle", name.Name + ".dll");
        return File.Exists(file) ? context.LoadFromAssemblyPath(file) : null;
    };
}
