using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CmeMonitor;

public sealed partial class AtasMboBridge
{
    // Opt in only on the NQ chart. The existing MCP reader owns the schema, directory
    // and rolling retention policy. No new cache is created on a fresh installation.
    private volatile bool shareDepth;
    [DisplayName("Share NQ depth with existing local MCP")]
    public bool ShareNqDepth { get => shareDepth; set => shareDepth = value; }
    private long depthCount;
    private sealed record Sample(string Name, long Count, List<Row> Rows);
    private volatile Sample? shared;
    private static readonly Regex Nq = new(@"^#?NQ(?:[HMUZ][0-9]{1,4})?$", RegexOptions.CultureInvariant);

    private List<Row>? CaptureDepth()
    {
        var last = Interlocked.Read(ref depthEvent);
        var levels = MarketDepthInfo?.GetMarketDepthSnapshot() ?? throw new InvalidDataException();
        return DepthRows(levels, last, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    // A single consumer outside all ATAS callbacks and the gateway send loop.
    // While the gateway is active, reuse exactly its immutable price rows and clocks.
    private async Task ExportDepth()
    {
        var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "Desktop", "ATASX", "nq-depth-bridge", "data");
        DepthSink? sink = null;
        try
        {
            while (!stop.IsCancellationRequested)
            {
                await Task.Delay(1000, stop.Token);
                try
                {
                    var info = InstrumentInfo;
                    var name = info?.Instrument ?? "";
                    if (!shareDepth || info == null || info.TickSize != .25m || info.OriginalTickSize != .25m ||
                        !Nq.IsMatch(name) || !Directory.Exists(path))
                    {
                        sink?.Dispose(); sink = null; shared = null;
                        continue;
                    }
                    if (sink?.Name != name)
                    {
                        sink?.Dispose(); sink = null;
                        sink = new DepthSink(path, name);
                    }
                    var sample = shared;
                    if (sample == null || sample.Name != name ||
                        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - sample.Rows[0].Time is < 0 or >= 500)
                    {
                        // Keep the existing one-second reader useful when the local monitor is closed.
                        bool connected;
                        lock (gate) connected = pending != null;
                        if (connected || Interlocked.Read(ref depthEvent) == 0) continue;
                        if (CaptureDepth() is not { } rows) continue;
                        sample = new(name, Interlocked.Read(ref depthCount), rows);
                    }
                    if (shareDepth && !stop.IsCancellationRequested && InstrumentInfo?.Instrument == name)
                        sink.Publish(sample);
                }
                catch (Exception) { sink?.Dispose(); sink = null; } // Fail closed. The reader detects stale output.
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        finally { sink?.Dispose(); }
    }

    private sealed class DepthSink : IDisposable
    {
        private readonly string path;
        private readonly FileStream lease;
        private readonly string session = Guid.NewGuid().ToString("N");
        private string? minute;
        internal string Name { get; }

        internal DepthSink(string path, string name)
        {
            if (!Nq.IsMatch(name)) throw new InvalidDataException();
            Name = name;
            this.path = path;
            for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent)
                if (dir.LinkTarget != null) throw new InvalidDataException();
            var file = new FileInfo(Path.Combine(path, "writer.lock"));
            if (!file.Exists || file.LinkTarget != null) throw new InvalidDataException();
            lease = new FileStream(file.FullName, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        }

        internal void Publish(Sample sample)
        {
            var rows = sample.Rows;
            var header = rows[0];
            if (sample.Name != Name || header.Kind != 23 || header.Priority <= 0 || header.Priority > header.Time)
                throw new InvalidDataException();
            var utc = DateTimeOffset.FromUnixTimeMilliseconds(header.Time).UtcDateTime;
            var bids = new List<decimal[]>();
            var asks = new List<decimal[]>();
            foreach (var row in rows)
                if (row.Kind is 21 or 22) (row.Kind == 21 ? bids : asks).Add([row.Price / 4m, row.Qty]);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new {
                schema = 1, source = "ATAS public Indicator.MarketDepthInfo API (CME Monitor)",
                session_id = session, instrument = Name, captured_utc = utc,
                last_depth_event_utc = DateTimeOffset.FromUnixTimeMilliseconds(header.Priority).UtcDateTime,
                depth_event_count = sample.Count, max_levels_per_side = 200, tick_size = .25m,
                bids, asks, error = (string?)null, history_kind = "sampled_dom_not_native_heatmap",
                sample_interval_seconds = 1
            });
            var tmp = Path.Combine(path, session + ".tmp");
            try
            {
                using (var output = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    output.Write(bytes);
                File.Move(tmp, Path.Combine(path, "latest.json"), true);
            }
            finally { File.Delete(tmp); }
            if (header.Time - header.Priority > 10000) return;
            var key = utc.ToString("yyyyMMdd-HHmm", System.Globalization.CultureInfo.InvariantCulture);
            var history = new FileInfo(Path.Combine(path, "depth-" + key + ".jsonl"));
            if (history.LinkTarget != null) return;
            using (var output = new FileStream(history.FullName, FileMode.Append, FileAccess.Write, FileShare.Read))
                if (output.Length + bytes.Length + 1 <= 4 * 1024 * 1024)
                {
                    output.Write(bytes);
                    output.WriteByte(10);
                }
            if (key == minute) return;
            minute = key;
            foreach (var old in new DirectoryInfo(path).GetFiles("depth-*.jsonl")
                .Where(f => f.LinkTarget == null && Regex.IsMatch(f.Name, @"^depth-[0-9]{8}-[0-9]{4}\.jsonl$"))
                .OrderByDescending(f => f.Name, StringComparer.Ordinal).Skip(60))
                old.Delete();
        }

        public void Dispose() => lease.Dispose();
    }
}
