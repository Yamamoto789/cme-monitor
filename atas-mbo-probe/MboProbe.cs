using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Text.Json;
using System.Threading;
using ATAS.Indicators;
using ATAS.DataFeedsCore;
using Kind = ATAS.DataFeedsCore.MarketByOrderUpdateTypes;
using Reason = ATAS.DataFeedsCore.MarketByOrderReason;

namespace CmeMonitor;

[DisplayName("CME Monitor - MBO Probe")]
[Description("Counts order-level updates for the chart. No order routing or raw data recording. Remove after testing.")]
public sealed class MboProbe : Indicator
{
    private readonly object gate = new();
    private readonly string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "Library", "Caches", "CmeMonitorMboProbe", Guid.NewGuid().ToString("N") + ".json");
    private Timer? timer;
    private int started, writing;
    private bool disposed;
    private string state = "subscribing", chart = "", exchange = "", securityCode = "";
    private string? error;
    private int snapshotRows, snapshotIds;
    private long batches, idBatches, snapshotUpdates, adds, changes, deletes, withId, withPriority;
    private long cancels, executes, unknownReason, trades, passiveIds, activeIds, timedIds;
    private DateTime? lastIdUtc, lastTradeUtc;
    private long? lastSourceNs;
    private long firstId;
    private bool multipleIds;

    public MboProbe() : base(true)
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
            lock (gate)
            {
                if (disposed) return;
                chart = InstrumentInfo?.Instrument ?? "";
                exchange = InstrumentInfo?.Exchange ?? "";
                timer = new Timer(Report, null, 500, 1000);
            }
            await SubscribeMarketByOrderData();
            lock (gate) { if (disposed) return; state = "subscribed"; }
            int n = 0, ids = 0;
            foreach (var order in MarketByOrders)
            {
                n++;
                if (order.ExchangeOrderId > 0) ids++;
            }
            lock (gate) { snapshotRows = n; snapshotIds = ids; }
        }
        catch (Exception ex)
        {
            lock (gate)
            {
                error = (state == "subscribed" ? "snapshot: " : "subscription: ") + ex.GetType().Name;
                if (state != "subscribed") state = "failed";
            }
        }
    }

    protected override void OnMarketByOrdersChanged(IEnumerable<MarketByOrder> values)
    {
        lock (gate)
        {
            if (disposed) return;
            bool gotId = false;
            batches++;
            foreach (var row in values)
            {
                if (row == null) continue;
                if (securityCode.Length == 0) securityCode = row.Security?.Code ?? "";
                switch (row.Type)
                {
                    case Kind.Snapshot: snapshotUpdates++; continue;
                    case Kind.New: adds++; break;
                    case Kind.Change: changes++; break;
                    case Kind.Delete: deletes++; break;
                    default: continue;
                }
                if (row.ExchangeOrderId <= 0) continue;
                gotId = true;
                withId++;
                if (firstId == 0) firstId = row.ExchangeOrderId;
                if (firstId != row.ExchangeOrderId) multipleIds = true;
                if (row.Priority > 0) withPriority++;
                if (row.Reason == Reason.Cancel) cancels++;
                if (row.Reason == Reason.Execute) executes++;
                if (row.Reason == Reason.Unknown) unknownReason++;
                lastSourceNs = row.SourceTimeNs > 0 ? row.SourceTimeNs : null;
                if (lastSourceNs != null) timedIds++;
            }
            if (gotId) { idBatches++; lastIdUtc = DateTime.UtcNow; }
        }
    }

    protected override void OnNewTrade(MarketDataArg trade)
    {
        lock (gate)
        {
            if (disposed) return;
            trades++;
            if (trade.ExchangeOrderId > 0) passiveIds++;
            if (trade.AggressorExchangeOrderId > 0) activeIds++;
            lastTradeUtc = DateTime.UtcNow;
        }
    }

    private void Report(object? unused)
    {
        if (Interlocked.Exchange(ref writing, 1) != 0) return;
        var tmp = path + ".tmp";
        try
        {
            object data;
            lock (gate)
            {
                if (disposed) return;
                data = new { capturedUtc = DateTime.UtcNow, chart, exchange, securityCode, state, error,
                    snapshotRows, snapshotIds, batches, idBatches, snapshotUpdates,
                    adds, changes, deletes, withId, multipleIds, withPriority, timedIds, lastSourceNs,
                    cancels, executes, unknownReason, trades, passiveIds, activeIds, lastIdUtc, lastTradeUtc };
            }
            if (!OperatingSystem.IsMacOS()) return;
            Directory.CreateDirectory(Path.GetDirectoryName(path)!, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            File.WriteAllText(tmp, JsonSerializer.Serialize(data));
            lock (gate) { if (!disposed) File.Move(tmp, path, true); else File.Delete(tmp); }
        }
        catch (Exception ex) { lock (gate) { error = "report: " + ex.GetType().Name; } }
        finally { Volatile.Write(ref writing, 0); }
    }

    protected override void OnDispose()
    {
        lock (gate) { disposed = true; timer?.Dispose(); firstId = 0; }
        try { File.Delete(path); File.Delete(path + ".tmp"); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        base.OnDispose();
    }
}
