"""R | Protocol message allowlist. Load descriptor bytes without running vendor code."""
import ast
import hashlib
import zipfile
from pathlib import Path
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

WHEEL = Path(__file__).parent / ".venv/async_rithmic-2.0.1-py3-none-any.whl"
SDK_FILE = Path(__file__).parent / ".venv/rprotocol-0.91.0.0.pb"
SDK_ACTIVE = SDK_FILE.is_file()
TEMPLATE_VERSION = "5.55" if SDK_ACTIVE else "3.9"
SHA256 = "105619e6955409c19ef9da9632b9b6699808a196dc4d3df0a3e491f90fbcda1a"
SEND = {10, 12, 16, 18, 100, 109, 113, 115, 117}
NAMES = {
    0:"base", 10:"request_login", 11:"response_login",
    12:"request_logout", 13:"response_logout",
    16:"request_rithmic_system_info", 17:"response_rithmic_system_info",
    18:"request_heartbeat", 19:"response_heartbeat", 75:"reject", 77:"forced_logout",
    100:"request_market_data_update", 101:"response_market_data_update",
    109:"request_search_symbols", 110:"response_search_symbols",
    113:"request_front_month_contract", 114:"response_front_month_contract",
    115:"request_depth_by_order_snapshot", 116:"response_depth_by_order_snapshot",
    117:"request_depth_by_order_updates", 118:"response_depth_by_order_updates",
    150:"last_trade", 151:"best_bid_offer", 156:"order_book",
    160:"depth_by_order",
}

def official_schemas(data):
    files = descriptor_pb2.FileDescriptorSet.FromString(data).file
    by_name = {entry.name: entry for entry in files}
    if len(files) != len(NAMES) or set(by_name) != {n+".proto" for n in NAMES.values()}:
        raise ValueError("Unexpected SDK descriptor set")
    pool = descriptor_pool.DescriptorPool()
    result = {}
    for kind, name in NAMES.items():
        proto = by_name[name+".proto"]
        [message] = proto.message_type
        desc = pool.Add(proto).message_types_by_name[message.name]
        if desc.fields_by_name["template_id"].number != 154467:
            raise ValueError("Unexpected message header")
        result[kind] = message_factory.GetMessageClass(desc)
    return result

def schemas():
    if SDK_ACTIVE:
        return official_schemas(SDK_FILE.read_bytes())
    if hashlib.sha256(WHEEL.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Schema wheel checksum mismatch")
    pool = descriptor_pool.DescriptorPool()
    result = {}
    with zipfile.ZipFile(WHEEL) as z:
        for kind, name in NAMES.items():
            code = z.read(f"async_rithmic/protocol_buffers/{name}_pb2.py")
            [raw] = [n.value for n in ast.walk(ast.parse(code))
                     if isinstance(n, ast.Constant) and isinstance(n.value, bytes)]
            proto = descriptor_pb2.FileDescriptorProto.FromString(raw)
            desc = pool.Add(proto).message_types_by_name[proto.message_type[0].name]
            result[kind] = message_factory.GetMessageClass(desc)
    return result

TYPES = schemas()

def encode(kind, **params):
    if kind not in SEND or (kind == 10 and params.get('infra_type') != 1):
        raise ValueError("Only market data requests permitted")
    payload = TYPES[kind](template_id=kind, **params).SerializeToString()
    return len(payload).to_bytes(4, "big") + payload

def decode(frame):
    if not isinstance(frame, bytes) or len(frame) <= 4 or int.from_bytes(frame[:4], "big") != len(frame)-4:
        raise ValueError("Invalid Rithmic frame")
    data = frame[4:]
    base = TYPES[0].FromString(data)
    if not base.template_id:
        raise ValueError("No template id")
    return TYPES.get(base.template_id, TYPES[0]).FromString(data)
