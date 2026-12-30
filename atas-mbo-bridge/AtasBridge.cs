using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using ATAS.Indicators;
using ATAS.DataFeedsCore;
using Kind = ATAS.DataFeedsCore.MarketByOrderUpdateTypes;

namespace CmeMonitor;

[DisplayName("CME Monitor - MBO 2")]
[Description("Read-only MBO and trades for the local CME Monitor. No recording or order routing.")]
public sealed class AtasMboBridge : Indicator
{
    private const int Limit = 100_000;
    private readonly object gate = new();
    private readonly CancellationTokenSource stop = new();
    private int started;
    private IMboAnalyticsDataProvider? provider;
    private long began;
    private int analytics;
    private string? symbol;
    private List<Row>? pending;
    private readonly ReceiveClock clock = new();
    private readonly record struct Row(long Kind, long Id, long Price, long Qty, long Priority, long Time);

    public AtasMboBridge() : base(true)
    {
        DataSeries[0].IsHidden = true;
        DenyToChangePanel = true;
    }

    protected override void OnInitialize() => Start();
    protected override void OnCalculate(int bar, decimal value) => Start();

    private async void Start()
    {
        if (Interlocked.Exchange(ref started, 1) != 0) return;
        try
        {
            await SubscribeMarketByOrderData();
            if (!stop.IsCancellationRequested)
            {
                _ = Task.Run(Pump);
                await ListenAnnotations();
            }
        }
        catch (Exception) { Interlocked.Exchange(ref started, 0); }
    }

    // Optional public provider. No storage reads, historical requests or
    // changes to platform settings. The live order stream works independently.
    private async Task ListenAnnotations()
    {
        try
        {
            if (DataProvider == null || !DataProvider.TryGetMboAnalyticsDataProvider(out var source) || source == null)
                return;
            await source.SubscribeMboAnalyticsData();
            lock (gate)
            {
                if (!stop.IsCancellationRequested)
                {
                    provider = source;
                    source.MboAnnotatedTradesEmitted += Annotated;
                    source.MboIcebergsChanged += Icebergs;
                    analytics = 1;
                    return;
                }
            }
            source.UnsubscribeMboAnalyticsData();
        }
        catch (Exception) { analytics = -1; }
    }

    private void Annotated(IReadOnlyList<MboAnnotatedTrade> rows)
    {
        lock (gate)
        {
            if (pending == null) return;
            foreach (var t in rows)
            {
                if (pending.Count >= Limit) { pending = null; return; }
                if (t.Direction == ATAS.DataFeedsCore.TradeDirection.Between || t.EventMs < began) continue;
                var kind = t.Kind == MboTradeKind.Stop ? 8 : t.IsSweep ? 10 : 6;
                if (t.Direction == ATAS.DataFeedsCore.TradeDirection.Sell) kind++;
                pending.Add(new(kind, t.AggressorOrderId.GetValueOrDefault(), Ticks(t.Price), Size(t.Volume),
                    t.Id, t.EventMs));
            }
        }
    }

    private void Icebergs(IReadOnlyList<MboIcebergRecord> rows)
    {
        lock (gate)
        {
            if (pending == null) return;
            foreach (var o in rows)
            {
                if (pending.Count >= Limit) { pending = null; return; }
                if (o.Hidden < 5 || o.LastMs < began || o.Side == MboOrderSide.Unknown || o.MultiPrice) continue;
                var kind = (o.NativeRefreshConfirmed ? 14 : 12) + (o.Side == MboOrderSide.Ask ? 1 : 0);
                pending.Add(new(kind, o.OrderId, Ticks(o.Price), Size(o.Filled), Size(o.Hidden), o.LastMs));
            }
        }
    }

    private static long Ticks(decimal p) => p > 0 && p < 10000000 && p * 4 % 1 == 0 ? (long)(p * 4) : 0;
    private static long Size(decimal q) => q > 0 && q <= 100000000 && q % 1 == 0 ? (long)q : 0;
    private static Row Order(MarketByOrder o, bool snapshot)
    {
        long type = !snapshot && o.Type == Kind.Delete ? 0 :
            o.Side == ATAS.DataFeedsCore.MarketDataType.Bid ? 1 : o.Side == ATAS.DataFeedsCore.MarketDataType.Ask ? 2 : -1;
        return new(type, o.ExchangeOrderId, Ticks(o.Price), Size(o.Volume), o.Priority, o.SourceTimeNs / 1000000);
    }

    // Callbacks only copy values. The writer takes ownership of whole batches.
    protected override void OnMarketByOrdersChanged(IEnumerable<MarketByOrder> values)
    {
        lock (gate)
        {
            if (pending == null) return;
            foreach (var o in values)
            {
                if (pending.Count >= Limit || o.Security?.Code != symbol ||
                    o.Type is not (Kind.New or Kind.Change or Kind.Delete))
                {
                    pending = null; // re-image after reset, symbol change, or overflow
                    return;
                }
                pending.Add(Order(o, false));
            }
        }
    }

    protected override void OnNewTrade(MarketDataArg t)
    {
        lock (gate)
        {
            if (pending == null) return;
            if (pending.Count > Limit - 2) { pending = null; return; } // both rows or neither
            var receiveUs = clock.UnixUs();
            // Use one read for both wire records, including at a millisecond rollover.
            var ms = receiveUs / 1000;
            var kind = t.Direction switch { ATAS.Indicators.TradeDirection.Buy => 3, ATAS.Indicators.TradeDirection.Sell => 4, _ => 5 };
            // Kind 20 times the trade row that follows it: source (0 = unknown) and receive, Unix us.
            pending.Add(new(20, SourceUs(t.Time, receiveUs), receiveUs, 0, 0, ms));
            pending.Add(new(kind, t.ExchangeOrderId.GetValueOrDefault(), Ticks(t.Price), Size(t.Volume),
                t.AggressorExchangeOrderId.GetValueOrDefault(), ms));
        }
    }

    // MarketDataArg.Time documents neither zone nor clock. Zone offsets are multiples of
    // 15 minutes, so only a value this close to the receive time can be read as UTC.
    internal static long SourceUs(DateTime time, long receiveUs)
    {
        if (time.Kind == DateTimeKind.Local) time = time.ToUniversalTime();
        var us = (time.Ticks - DateTime.UnixEpoch.Ticks) / TimeSpan.TicksPerMicrosecond;
        return Math.Abs(us - receiveUs) <= 10_000_000 ? us : 0;
    }

    private static void Send(BinaryWriter w, long seq, List<Row> rows)
    {
        w.Write(seq);
        w.Write((long)rows.Count);
        foreach (var r in rows)
        {
            w.Write(r.Kind); w.Write(r.Id); w.Write(r.Price);
            w.Write(r.Qty); w.Write(r.Priority); w.Write(r.Time);
        }
        w.Flush();
    }

    private async Task Pump()
    {
        var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "Library", "Caches", "CmeMonitorAtas", "mbo.sock");
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                socket.SendTimeout = 1500;
                socket.Connect(new UnixDomainSocketEndPoint(path));
                using var writer = new BinaryWriter(new BufferedStream(new NetworkStream(socket), 32768));
                string? code = null;
                foreach (var o in MarketByOrders) { code = o.Security?.Code; break; }
                if (code == null || code.Length is < 4 or > 5 || !(code.StartsWith("NQ") || code.StartsWith("ES")))
                    throw new InvalidDataException();
                lock (gate) { symbol = code; began = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); pending = new(); }
                // Subscribe before taking the image. Replay the overlap as absolute sizes.
                var image = new List<Row>();
                foreach (var o in MarketByOrders)
                {
                    if (o.Security?.Code != code || image.Count >= Limit) throw new InvalidDataException();
                    image.Add(Order(o, true));
                }
                writer.Write(Encoding.ASCII.GetBytes("CME2" + code.PadRight(8)));
                Send(writer, 0, image);
                long seq = 0;
                var last = Environment.TickCount64;
                while (!stop.IsCancellationRequested)
                {
                    await Task.Delay(20, stop.Token);
                    List<Row> batch;
                    lock (gate)
                    {
                        if (pending == null) break;
                        if (pending.Count == 0 && Environment.TickCount64 - last < 400) continue;
                        batch = pending;
                        pending = new();
                    }
                    if (seq == 0 || batch.Count == 0) batch.Add(new(16, analytics, 0, 0, 0, 0));
                    Send(writer, ++seq, batch);
                    last = Environment.TickCount64;
                }
            }
            catch (OperationCanceledException) { return; }
            catch (Exception) { /* Retry with a fresh image. Never log market data. */ }
            finally { lock (gate) { pending = null; symbol = null; } }
            if (!stop.IsCancellationRequested) await Task.Delay(1200);
        }
    }

    protected override void OnDispose()
    {
        stop.Cancel();
        lock (gate) { pending = null; }
        var source = provider;
        if (source != null)
        {
            source.MboAnnotatedTradesEmitted -= Annotated;
            source.MboIcebergsChanged -= Icebergs;
            try { source.UnsubscribeMboAnalyticsData(); } catch (Exception) { }
        }
        base.OnDispose();
    }
}

// UTC receive time that advances with the monotonic clock, so gaps between trades
// ignore wall-clock slewing. Values are 100 ns ticks. Callers hold the gate.
internal sealed class ReceiveClock
{
    internal const long Step = 2 * TimeSpan.TicksPerMillisecond;
    private const long Second = TimeSpan.TicksPerSecond;
    private long mono, utc, drift;
    private bool set;

    internal long UnixUs()
    {
        var a = Stopwatch.GetTimestamp();
        var wall = DateTime.UtcNow.Ticks;
        // A thread switch between the reads makes this wall sample useless.
        var close = Stopwatch.GetElapsedTime(a).Ticks <= 100 * TimeSpan.TicksPerMicrosecond;
        var now = Map(Stopwatch.GetElapsedTime(0, a).Ticks, close || !set ? wall : null);
        return (now - DateTime.UnixEpoch.Ticks) / TimeSpan.TicksPerMicrosecond;
    }

    // Small errors are absorbed over the next second and keep time increasing.
    // Larger ones (sleep, clock set, long silence) jump to the wall clock, even backwards.
    internal long Map(long now, long? wall)
    {
        var elapsed = now - mono;
        var time = utc + elapsed + drift * Math.Min(elapsed, Second) / Second;
        if (wall is not long w) return time;
        var error = w - time;
        if (!set || Math.Abs(error) > Step) (set, mono, utc, drift) = (true, now, time = w, 0);
        else if (elapsed >= Second) (mono, utc, drift) = (now, time, error);
        return time;
    }
}
