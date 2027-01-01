// The order book image, driven by ATAS's own order cache with synthetic orders.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ATAS.DataFeedsCore;
using ATAS.Indicators;
using CmeMonitor;
using Kind = ATAS.DataFeedsCore.MarketByOrderUpdateTypes;
using Side = ATAS.DataFeedsCore.MarketDataType;
using Level = ATAS.Indicators.MarketDataType;

static class BookTests
{
    private static readonly ATAS.DataFeedsCore.Security Nq = new() { Code = "NQH7" };

    // Prices are quarter ticks, as on the wire.
    private static MarketByOrder Row(Kind type, long id, Side side, long price, long size = 1) => new()
    {
        Security = Nq, Type = type, ExchangeOrderId = id, Side = side, Price = price / 4m, Volume = size,
        Priority = id, Time = DateTime.UtcNow, SourceTimeNs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1_000_000
    };

    internal static void Rules(Action<bool, string> check)
    {
        MarketByOrder bid = Row(Kind.New, 1, Side.Bid, 400), ask = Row(Kind.New, 2, Side.Ask, 402);
        check(AtasMboBridge.Settled([bid, ask]) && !AtasMboBridge.Settled([bid]) && !AtasMboBridge.Settled([ask]) &&
            !AtasMboBridge.Settled([]), "a settled book needs both sides");
        check(!AtasMboBridge.Settled([bid, ask, Row(Kind.New, 3, Side.Bid, 402)]) &&
            !AtasMboBridge.Settled([bid, ask, Row(Kind.New, 3, Side.Ask, 399)]), "shared and crossed prices are not settled");

    }

    // Members of the platform interfaces that the bridge reads. Everything else returns a default.
    public class Stub : DispatchProxy
    {
        internal Dictionary<string, Func<object?[], object?>> Calls = new();
        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (Calls.TryGetValue(method!.Name, out var call)) return call(args!);
            var type = method.ReturnType;
            if (type == typeof(Task)) return Task.CompletedTask;
            var empty = type.IsValueType ? type != typeof(void) : !type.IsAbstract && type.GetConstructor(Type.EmptyTypes) != null;
            return empty ? Activator.CreateInstance(type) : null;
        }
        internal static T Make<T>(Dictionary<string, Func<object?[], object?>> calls) where T : class
        {
            var stub = Create<T, Stub>();
            ((Stub)(object)stub).Calls = calls;
            return stub;
        }
    }

    // A bridge on the ATAS cache, and the gateway's side of the socket.
    private sealed class Rig : IDisposable
    {
        internal readonly MarketByOrdersManager Cache = new();
        internal volatile MarketDataArg[] Dom = [];
        internal long Tape;
        private readonly Indicator bridge;
        private readonly Socket listener = new(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        private readonly CancellationTokenSource stop = new();
        private Action<IEnumerable<MarketDataArg>>? depths, trades;

        internal Rig(Type type, string home)
        {
            var folder = Directory.CreateDirectory(Path.Combine(home, "Library", "Caches", "CmeMonitorAtas")).FullName;
            var path = Path.Combine(folder, "mbo.sock");
            File.Delete(path);
            listener.Bind(new UnixDomainSocketEndPoint(path));
            listener.Listen();
            var online = Stub.Make<IOnlineDataProvider>(new()
            {
                ["get_MarketByOrders"] = _ => Cache.MarketByOrders,
                ["add_MarketByOrdersChanged"] = a => { Cache.Changed += (Action<IEnumerable<MarketByOrder>>)a[0]!; return null; },
                ["add_MarketDepthsChanged"] = a => { depths += (Action<IEnumerable<MarketDataArg>>)a[0]!; return null; },
                ["add_NewTrades"] = a => { trades += (Action<IEnumerable<MarketDataArg>>)a[0]!; return null; },
                ["GetMarketDepthSnapshot"] = _ => Dom
            });
            var info = new MarketDepthInfoProvider(online);
            var instrument = new InstrumentInfo("NQH7", "CME", 0.25m, 0);
            var trading = Stub.Make<ITradingManager>(new());
            bridge = (Indicator)Activator.CreateInstance(type)!;
            bridge.DataProvider = Stub.Make<IIndicatorDataProvider>(new()
            {
                ["get_OnlineDataProvider"] = _ => online, ["get_MarketDepthInfoProvider"] = _ => info,
                ["get_InstrumentInfo"] = _ => instrument, ["get_TradingManager"] = _ => trading
            });
        }
        private Task? pump, export;
        internal void EnableExport()
        {
            var type = bridge.GetType();
            type.GetProperty("ShareNqDepth")!.SetValue(bridge, true);
            export = (Task)type.GetMethod("ExportDepth", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(bridge, null)!;
        }
        internal void Announce() => depths?.Invoke(Dom);

        // Alternating trades at both visible prices, with the DOM moving after each one.
        private async Task Market()
        {
            for (var i = 0; !stop.IsCancellationRequested; i++)
            {
                await Task.Delay(20);
                var dom = Dom;
                if (dom.Length == 0) continue;
                if (Interlocked.Read(ref Tape) != 0)
                    trades?.Invoke([new() { Price = dom[i % 2].Price, OriginPrice = dom[i % 2].Price, Volume = 1, Time = DateTime.UtcNow,
                        Direction = i % 2 == 0 ? ATAS.Indicators.TradeDirection.Sell : ATAS.Indicators.TradeDirection.Buy }]);
                depths?.Invoke(dom);
            }
        }

        internal void Show(long bid, long ask) => Dom =
        [
            new() { DataType = Level.Bid, Price = bid / 4m, Volume = 5 }, new() { DataType = Level.Ask, Price = ask / 4m, Volume = 5 }
        ];

        internal async Task<Feed?> Accept(int seconds = 6)
        {
            // Start only after the caller has populated the synthetic cache.
            if (pump == null)
            {
                _ = Task.Run(Market);
                var method = bridge.GetType().GetMethod("Pump", BindingFlags.Instance | BindingFlags.NonPublic)!;
                pump = Task.Run(() => (Task)method.Invoke(bridge, null)!);
            }
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
            try { return new Feed(await listener.AcceptAsync(limit.Token)); }
            catch (OperationCanceledException) { return null; }
        }

        public void Dispose()
        {
            stop.Cancel();
            ((CancellationTokenSource)bridge.GetType().GetField("stop", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(bridge)!).Cancel();
            listener.Dispose();
            pump?.GetAwaiter().GetResult();
            export?.GetAwaiter().GetResult();
        }
    }

    private sealed class Feed(Socket socket) : IDisposable
    {
        private readonly NetworkStream stream = new(socket, true);
        private long next;
        internal string Header = "";

        // The next batch as rows of six, or null once the bridge has closed the connection.
        internal async Task<long[][]?> Batch(int milliseconds = 4000)
        {
            using var limit = new CancellationTokenSource(milliseconds);
            try
            {
                if (Header == "") Header = Encoding.ASCII.GetString(await Bytes(12, limit.Token));
                var header = await Bytes(16, limit.Token);
                if (BitConverter.ToInt64(header) != next++) throw new InvalidDataException("batch sequence gap");
                var count = BitConverter.ToInt64(header, 8);
                return (await Bytes((int)count * 48, limit.Token)).Chunk(8).Select(b => BitConverter.ToInt64(b)).Chunk(6).ToArray();
            }
            catch (Exception e) when (e is IOException or OperationCanceledException) { return null; }
        }
        private async Task<byte[]> Bytes(int count, CancellationToken limit)
        {
            var bytes = new byte[count];
            await stream.ReadExactlyAsync(bytes, limit);
            return bytes;
        }
        // Order rows until one matches, the connection closes, or the time is up.
        internal async Task<(List<long[]> Orders, bool Open)> Until(Func<long[], bool> last, int milliseconds = 2500)
        {
            var orders = new List<long[]>();
            var end = Environment.TickCount64 + milliseconds;
            while (Environment.TickCount64 < end)
            {
                if (await Batch() is not { } rows) return (orders, false);
                orders.AddRange(rows.Where(r => r[0] <= 2));
                if (rows.Any(last)) break;
            }
            return (orders, true);
        }
        public void Dispose() => stream.Dispose();
    }

    private static bool Ids(long[][]? image, params long[] ids) => image != null && image.Where(r => r[0] is 1 or 2).Select(r => r[1]).Order().SequenceEqual(ids);

    internal static async Task Stream(Type type, Action<bool, string> check)
    {
        // The real gateway may be running. Refuse to start unless the bridge resolves to the private home.
        var home = Directory.CreateTempSubdirectory("cm").FullName;
        var before = Environment.GetEnvironmentVariable("HOME");
        try
        {
            Environment.SetEnvironmentVariable("HOME", home);
            if (Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) != home) { check(false, "private home for the socket"); return; }
            // One at a time: every bridge connects to the same path.
            await Sharing(type, home, check);
            await InterruptedDepth(type, home, check);
            await InvalidInitialDepth(type, home, check);
            await Reset(type, home, check);
            await Settling(type, home, check);
            await Undeleted(type, home, check);
            await Unproven(type, home, check);
        }
        finally
        {
            Environment.SetEnvironmentVariable("HOME", before);
            Directory.Delete(home, true);
        }
    }

    private static async Task Sharing(Type type, string home, Action<bool, string> check)
    {
        var path = Directory.CreateDirectory(Path.Combine(home,"Desktop","ATASX","nq-depth-bridge","data")).FullName;
        var latest = Path.Combine(path,"latest.json");
        using var rig = new Rig(type, home);
        rig.Show(400, 401);
        rig.Announce();
        using (var old = new FileStream(Path.Combine(path, "writer.lock"),FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None))
        {
            rig.EnableExport();
            await Task.Delay(1200);
            check(!File.Exists(latest), "existing NQ writer retains the lease");
        }
        await Task.Delay(1100);
        check(File.Exists(latest), "NQ export without a running gateway");
        if (!File.Exists(latest)) return;
        using var first = JsonDocument.Parse(File.ReadAllBytes(latest));
        var d = first.RootElement;
        check(d.GetProperty("bids")[0][0].GetDecimal() == 100m && d.GetProperty("asks")[0][0].GetDecimal() == 100.25m &&
            d.GetProperty("instrument").GetString() == "NQH7" && d.GetProperty("schema").GetInt32() == 1,
            "MCP schema, instrument, side and tick conversion");
        rig.Cache.Update([Row(Kind.Snapshot,1,Side.Bid,400), Row(Kind.Snapshot,2,Side.Ask,401)]);
        using var feed = (await rig.Accept())!;
        var stamps = new HashSet<long>();
        for (var i=0; i<22; i++)
        {
            var batch = await feed.Batch();
            if (batch == null) break;
            foreach (var row in batch) if (row[0] == 23) stamps.Add(row[5]);
            if (stamps.Count >= 14) break;
        }
        using var second = JsonDocument.Parse(File.ReadAllBytes(latest));
        var next = second.RootElement;
        check(stamps.Contains(next.GetProperty("captured_utc").GetDateTimeOffset().ToUnixTimeMilliseconds()),
            "MCP reuses a CME3 snapshot with the original capture clock");
        check(next.GetProperty("session_id").GetString() == d.GetProperty("session_id").GetString() &&
            next.GetProperty("depth_event_count").GetInt64() > d.GetProperty("depth_event_count").GetInt64() &&
            Directory.GetFiles(path,"depth-*.jsonl").Length > 0, "MCP shared session, event counter and bounded history");
    }

    private static async Task InvalidInitialDepth(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.Snapshot, 1, Side.Bid, 400), Row(Kind.Snapshot, 2, Side.Ask, 401)]);
        rig.Show(401, 401);
        rig.Announce();
        using var feed = (await rig.Accept())!;
        check(await feed.Batch() == null && feed.Header == "", "a locked initial chart never starts a stream");
    }

    private static async Task InterruptedDepth(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.Snapshot, 1, Side.Bid, 400), Row(Kind.Snapshot, 2, Side.Ask, 401)]);
        rig.Show(400, 401);
        rig.Announce();
        using var feed = (await rig.Accept())!;
        check((await feed.Batch())?[0][0] == 23, "CME3 starts with a valid DOM");
        rig.Show(402, 401);
        var until = Environment.TickCount64 + 650;
        var omitted = 0;
        while (Environment.TickCount64 < until)
        {
            var batch = await feed.Batch();
            if (batch == null || batch.Any(r => r[0] is 21 or 22 or 23)) break;
            omitted++;
        }
        check(omitted >= 4 && Environment.TickCount64 >= until, "crossed samples send heartbeats without repeating depth");
        if (omitted < 4) return;
        rig.Dom = [rig.Dom[0]];
        await Task.Delay(160);
        rig.Cache.Update([Row(Kind.New, 3, Side.Bid, 399)]);
        var (rows, open) = await feed.Until(r => r[1] == 3 || r[0] == 23);
        check(open && rows.Count == 1 && rows[0][1] == 3, "a one-sided sample preserves the numbered order stream");
        rig.Show(399, 401);
        long[][]? fresh;
        do { fresh = await feed.Batch(); } while (fresh != null && fresh[0][0] != 23 && Environment.TickCount64 < until + 1700);
        check(fresh is { Length: >= 3 } && fresh[0][0] == 23 && fresh[1][2] == 399, "new depth resumes on the same connection");
        rig.Show(400, 401);
        rig.Dom[0].Volume = -1;
        var (_, stillOpen) = await feed.Until(_ => false, 600);
        check(!stillOpen, "malformed depth still forces a new snapshot");
    }

    // The platform clears its cache, then reloads it one side at a time.
    private static async Task Reset(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.Snapshot, 1, Side.Bid, 400), Row(Kind.Snapshot, 2, Side.Ask, 402)]);
        List<MarketByOrder> raised = [];
        rig.Cache.Changed += rows => raised.AddRange(rows);
        using (var feed = (await rig.Accept())!)
        {
            check(Ids(await feed.Batch(), 1, 2) && feed.Header == "CME2NQH7    ", "image keeps the CME2 header and every order");
            rig.Cache.Update([Row(Kind.Delete, 2, Side.Ask, 402), Row(Kind.New, 3, Side.Ask, 401)]);
            var (rows, _) = await feed.Until(r => r[1] == 3);
            check(rows.Any(r => r[0] == 0 && r[1] == 2) && rows.Any(r => r[0] == 2 && r[1] == 3), "real deletes and new orders still pass");
            raised.Clear();
            rig.Cache.Clear();
            check(raised.Count == 2 && raised.All(o => o.Type == Kind.Delete && o.Reason == MarketByOrderReason.Reset),
                "ATAS reports a cleared cache as deletes with reason Reset");
            (rows, var open) = await feed.Until(r => false, 1000);
            check(rows.Count == 0 && !open, "a cleared cache closes the connection and sends no cancellations");
        }
        rig.Cache.Update([Row(Kind.Snapshot, 11, Side.Bid, 400)]);
        var next = rig.Accept();
        _ = Task.Run(async () => { await Task.Delay(1900); rig.Cache.Update([Row(Kind.Snapshot, 12, Side.Ask, 401)]); });
        using var again = (await next)!;
        check(Ids(await again.Batch(), 11, 12), "a half-loaded cache is not sent, the full one is");
    }

    // A crossing that ends by itself, without any evidence being needed.
    private static async Task Settling(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.New, 1, Side.Bid, 400), Row(Kind.New, 2, Side.Ask, 401), Row(Kind.New, 3, Side.Bid, 401)]);
        using var feed = (await rig.Accept())!;
        _ = Task.Run(async () => { await Task.Delay(700); rig.Cache.Update([Row(Kind.Delete, 2, Side.Ask, 401), Row(Kind.New, 4, Side.Ask, 402)]); });
        check(Ids(await feed.Batch(), 1, 3, 4), "a 700 ms crossing settles before the image is sent");
    }

    // The delete overtook the image row, so ATAS keeps bid 9 for good and repeats it in every image.
    private static async Task Undeleted(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.Delete, 9, Side.Bid, 402)]);
        rig.Cache.Update([Row(Kind.Snapshot, 1, Side.Bid, 400), Row(Kind.Snapshot, 2, Side.Ask, 401), Row(Kind.Snapshot, 9, Side.Bid, 402)]);
        check(rig.Cache.MarketByOrders.Any(o => o.ExchangeOrderId == 9), "ATAS keeps an order whose delete came before its image row");
        rig.Show(400, 401);
        Interlocked.Exchange(ref rig.Tape, 1);
        using var feed = (await rig.Accept())!;
        var first = await feed.Batch();
        check(Ids(first, 1, 2, 9) && feed.Header == "CME3NQH7    " && first![0][0] == 23 &&
            first[1][0] == 21 && first[2][0] == 22, "crossed order cache preserves IDs and supplies an independent DOM");
        check(rig.Cache.MarketByOrders.Count() == 3, "the ATAS cache is untouched");
        rig.Cache.Update([Row(Kind.Change, 9, Side.Bid, 399, 2)]);
        var (rows, open) = await feed.Until(r => r[1] == 9);
        check(open && rows.Count == 1 && rows[0].AsSpan(0, 4).SequenceEqual(new long[] { 1, 9, 399, 2 }), "its next update is forwarded, no delete is made up");
    }

    // The same book while nothing trades, as before the open: the gateway must still see all original IDs.
    private static async Task Unproven(Type type, string home, Action<bool, string> check)
    {
        using var rig = new Rig(type, home);
        rig.Cache.Update([Row(Kind.New, 1, Side.Bid, 400), Row(Kind.New, 2, Side.Ask, 401), Row(Kind.New, 9, Side.Bid, 402)]);
        rig.Show(400, 401);
        using var feed = (await rig.Accept())!;
        var start = Environment.TickCount64;
        check(Ids(await feed.Batch(), 1, 2, 9), "without trades the crossed book is sent whole");
        check(Environment.TickCount64 - start < 2800, "and inside the gateway's 3 s limit");
    }
}
