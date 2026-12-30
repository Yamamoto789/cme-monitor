"""Read only this indicator's transient status. Never open ATAS account or history files."""
import json
import time
from datetime import datetime
from pathlib import Path

ROOT = Path.home() / "Library/Caches/CmeMonitorMboProbe"


def timestamp(value):
    # .NET trims fractional seconds to between 0 and 7 digits. Python 3.10 requires 3 or 6.
    if not value.endswith("Z"):
        raise ValueError("Expected a UTC timestamp")
    base, _, fraction = value[:-1].partition(".")
    if fraction and not fraction.isdigit():
        raise ValueError("Invalid UTC timestamp")
    return datetime.fromisoformat(base + "." + fraction[:6].ljust(6,"0") + "+00:00").timestamp()


def verdict(before, after, now):
    age = now - timestamp(after["capturedUtc"])
    if not -1 <= age < 4:
        return "狀態逾時或本機時鐘異常"
    if after["state"] != "subscribed":
        return "訂閱尚未完成或失敗"
    if not before or before["state"] != "subscribed":
        return "等待第二筆有效狀態"
    if any(before[k] != after[k] for k in ("chart", "exchange")):
        return "圖表已變更，請重新測試"
    if not after["chart"] and not after["securityCode"]:
        return "無法識別標的"
    elapsed = timestamp(after["capturedUtc"]) - timestamp(before["capturedUtc"])
    if not 0 < elapsed <= 12:
        return "缺少連續狀態"
    if (after["withId"] <= before["withId"] or after["idBatches"] <= before["idBatches"]
            or not after["lastIdUtc"] or not 0 <= now - timestamp(after["lastIdUtc"]) <= 5):
        return "未觀察到新的逐筆委託 ID 更新"
    if after["idBatches"] - before["idBatches"] < 2:
        return "僅收到一批逐筆更新，需繼續觀察"
    if not after["lastSourceNs"] or not before["lastSourceNs"]:
        return "逐筆更新持續到達，缺少可比較的交易所時間"
    if after["lastSourceNs"] <= before["lastSourceNs"]:
        return "逐筆更新到達，交易所時間未推進"
    gaps = [timestamp(r["lastIdUtc"]) - r["lastSourceNs"]/1e9 for r in (before, after)]
    if min(gaps) < -1:
        return "逐筆更新到達，時鐘或時間戳異常"
    if max(gaps) > 5:
        return "逐筆更新到達，來源時間落後或處於回放"
    return "多批 MBO 更新，來源時間接近本機接收時間（未驗證交易所權限）"


def read():
    result = {}
    for path in ROOT.glob("*.json"):
        try:
            if path.is_symlink() or path.stat().st_size > 16384:
                continue
            item = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(item, dict) and "capturedUtc" in item and "idBatches" in item:
                result[path.name] = item
        except (OSError, ValueError):
            pass
    return result


def main():
    before = read()
    if not before:
        print("未偵測到探針狀態。請確認 ATAS X 已連線、圖表已載入且已加入 CME Monitor - MBO Probe。")
        return 1
    print("正在比對兩次狀態，約需 5 秒…", flush=True)
    time.sleep(5)
    after = read()
    if not after:
        print("觀察期間探針已停止。")
        return 1
    for key, row in after.items():
        prev = before.get(key)
        try:
            print(row["exchange"], row["chart"], row["securityCode"], row["capturedUtc"])
            print(verdict(prev, row, time.time()))
            print("訂閱狀態", row["state"], "錯誤", row["error"] or "無")
            print("快照筆數 / 具 ID 筆數", row["snapshotRows"], "/", row["snapshotIds"])
            if prev:
                for k, title in (("idBatches","有 ID 的更新批次"), ("adds","新增"), ("changes","修改"),
                        ("deletes","刪除"), ("withId","含委託 ID"), ("withPriority","含正值優先序"),
                        ("timedIds","含來源時間"), ("cancels","標示撤單"), ("executes","標示執行"),
                        ("unknownReason","原因未知"), ("trades","成交"), ("passiveIds","成交帶被動方 ID"),
                        ("activeIds","成交帶主動方 ID")):
                    print(title, row[k] - prev[k])
            if row["lastSourceNs"] and row["lastIdUtc"]:
                print("最近一筆接收時間與來源時間差（秒，含本機時鐘誤差）",
                      round(timestamp(row["lastIdUtc"]) - row["lastSourceNs"]/1e9, 3))
        except (KeyError, ValueError, TypeError, OverflowError):
            print("狀態內容不完整，無法判定。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
