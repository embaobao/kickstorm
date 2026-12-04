#!/usr/bin/env python3
"""
零外部依赖的 Python 3 外部 AI 示例客户端（仅使用标准库实现 RFC 6455 WebSocket）。

用法示例：
  python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room RM_XXXX --team blue --slot 0 --name PyStriker

若省略 --room，会自动查询 /api/rooms 并加入第一个可用房间。
"""

import argparse
import base64
import hashlib
import json
import math
import os
import socket
import struct
import time
import urllib.parse
import urllib.request

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class SimpleWebSocket:
    """基于 Python 标准库 socket 的轻量 RFC 6455 文本 WebSocket 客户端。"""

    def __init__(self, url: str) -> None:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "ws":
            raise ValueError(f"当前零依赖示例仅支持 ws:// 协议，收到: {url}")
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        self.sock = socket.create_connection((host, port), timeout=10.0)
        self.sock.settimeout(None)
        self._buf = bytearray()

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))

        header = b""
        while b"\r\n\r\n" not in header:
            chunk = self.sock.recv(1024)
            if not chunk:
                raise ConnectionError("WebSocket 握手失败：连接被对端关闭")
            header += chunk
        head_bytes, rest = header.split(b"\r\n\r\n", 1)
        self._buf.extend(rest)

        head_text = head_bytes.decode("iso-8859-1")
        if "101" not in head_text.splitlines()[0]:
            raise ConnectionError(f"WebSocket 握手被拒绝: {head_text.splitlines()[0]}")
        expected = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        if expected not in head_text:
            raise ConnectionError("WebSocket Sec-WebSocket-Accept 校验不通过")

    def send_json(self, payload: dict) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._send_frame(0x1, raw)

    def _send_frame(self, opcode: int, data: bytes) -> None:
        header = bytearray([0x80 | opcode])
        length = len(data)
        mask_key = os.urandom(4)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask_key)
        masked = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))
        self.sock.sendall(bytes(header) + masked)

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise EOFError("WebSocket 连接已断开")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def recv_json(self) -> dict | None:
        while True:
            b1, b2 = self._read_exact(2)
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask_key = self._read_exact(4) if masked else None
            payload = self._read_exact(length)
            if mask_key:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                return None
            if opcode == 0x9:  # Ping -> Pong
                self._send_frame(0xA, payload)
                continue
            if opcode == 0x1:  # Text
                return json.loads(payload.decode("utf-8"))

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def compute_decision(obs: dict) -> dict:
    """规则型智能足球决策：持球射门/超级射门/传球、无球逼抢/铲断、门将守门。"""
    self_p = obs["self"]
    ball = obs["ball"]
    attack_goal_x = obs["attackGoalX"]
    defend_goal_x = obs["defendGoalX"]
    teammates = obs["teammates"]
    opponents = obs["opponents"]
    phase = obs["phase"]

    if phase not in ("playing", "overtime", "penalty"):
        return {"type": "ai_action", "moveX": 0.0, "moveZ": 0.0, "action": "none"}

    # 门将逻辑：沿门线预测球路
    if self_p["role"] == "goalkeeper":
        sign = -1.0 if defend_goal_x < 0 else 1.0
        home_x = defend_goal_x - sign * 1.4
        target_z = max(-3.4, min(3.4, ball["z"] * 0.72))
        if abs(ball["vx"]) > 2.0 and (ball["vx"] * sign > 0):
            t = min(0.8, abs((home_x - ball["x"]) / ball["vx"]))
            target_z = max(-3.6, min(3.6, ball["z"] + ball["vz"] * t))
        if self_p["hasBall"]:
            return {
                "type": "ai_action",
                "moveX": attack_goal_x - self_p["x"],
                "moveZ": -self_p["z"] * 0.3,
                "action": "pass",
                "targetX": attack_goal_x - self_p["x"],
                "targetZ": -self_p["z"] * 0.3,
            }
        return {
            "type": "ai_action",
            "moveX": home_x - self_p["x"],
            "moveZ": target_z - self_p["z"],
            "action": "sprint" if abs(target_z - self_p["z"]) > 1.5 and self_p["sprintReady"] else "none",
        }

    # 持球进攻
    if self_p["hasBall"]:
        dist_goal = math.hypot(attack_goal_x - self_p["x"], -self_p["z"])
        opp_gk = next((o for o in opponents if o["role"] == "goalkeeper"), None)
        aim_z = -2.6 if (opp_gk and opp_gk["z"] > 0) else 2.6
        dx = attack_goal_x - self_p["x"]
        dz = aim_z - self_p["z"]

        if self_p["superReady"] and dist_goal < 20.0:
            return {
                "type": "ai_action",
                "moveX": dx,
                "moveZ": dz,
                "action": "super_shot",
                "targetX": dx,
                "targetZ": dz,
            }
        if dist_goal < 15.5 or phase == "penalty":
            charge = max(0.5, min(0.95, dist_goal / 16.0))
            return {
                "type": "ai_action",
                "moveX": dx,
                "moveZ": dz,
                "action": "shoot",
                "charge": charge,
                "targetX": dx,
                "targetZ": dz,
            }

        # 前方遇拦截时给队友传球
        attack_dir = 1.0 if attack_goal_x > 0 else -1.0
        nearest_opp = min(
            (math.hypot(o["x"] - self_p["x"], o["z"] - self_p["z"]) for o in opponents),
            default=99.0,
        )
        if nearest_opp < 3.2:
            for mate in teammates:
                if mate["role"] != "goalkeeper" and (mate["x"] - self_p["x"]) * attack_dir > 1.5:
                    return {
                        "type": "ai_action",
                        "moveX": mate["x"] - self_p["x"],
                        "moveZ": mate["z"] - self_p["z"],
                        "action": "pass",
                        "targetX": mate["x"] - self_p["x"],
                        "targetZ": mate["z"] - self_p["z"],
                    }

        return {
            "type": "ai_action",
            "moveX": dx,
            "moveZ": dz * 0.5,
            "action": "sprint" if self_p["sprintReady"] and dist_goal > 10 else "none",
        }

    # 无球追球与抢断
    pred_x = ball["x"] + ball["vx"] * 0.16
    pred_z = ball["z"] + ball["vz"] * 0.16
    dist_ball = math.hypot(ball["x"] - self_p["x"], ball["z"] - self_p["z"])
    opp_carrier = next((o for o in opponents if o["hasBall"]), None)
    if opp_carrier and self_p["tackleReady"]:
        dist_carrier = math.hypot(opp_carrier["x"] - self_p["x"], opp_carrier["z"] - self_p["z"])
        if 1.1 < dist_carrier < 2.6:
            return {
                "type": "ai_action",
                "moveX": opp_carrier["x"] - self_p["x"],
                "moveZ": opp_carrier["z"] - self_p["z"],
                "action": "tackle",
            }

    return {
        "type": "ai_action",
        "moveX": pred_x - self_p["x"],
        "moveZ": pred_z - self_p["z"],
        "action": "sprint" if dist_ball > 5.5 and self_p["sprintReady"] else "none",
    }


def discover_room(ws_url: str) -> str:
    http_base = ws_url.replace("ws://", "http://", 1).removesuffix("/ws")
    with urllib.request.urlopen(f"{http_base}/api/rooms", timeout=5) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    rooms = data.get("rooms", [])
    if not rooms:
        raise RuntimeError("当前没有可用房间，请先通过 --room 指定或在浏览器创建房间")
    return rooms[0]["roomId"]


def main() -> None:
    parser = argparse.ArgumentParser(description="LAN Soccer 3D 零依赖 Python 外部 AI")
    parser.add_argument("--url", default="ws://127.0.0.1:3001/ws", help="服务端 WebSocket 地址")
    parser.add_argument("--room", default="", help="目标房间 ID（省略则自动接入首个房间）")
    parser.add_argument("--team", choices=["red", "blue"], default="blue", help="加入队伍")
    parser.add_argument("--slot", type=int, default=0, help="槽位编号（0=主力前锋）")
    parser.add_argument("--name", default="PyBot", help="AI 展示名称")
    parser.add_argument("--max-seconds", type=float, default=0.0, help="可选自动退出秒数（0 表示不限）")
    args = parser.parse_args()

    room_id = args.room or discover_room(args.url)
    print(f"[PyAI] 正在连接 {args.url} -> 房间 {room_id} ({args.team} #{args.slot})")
    ws = SimpleWebSocket(args.url)
    start_ts = time.monotonic()
    last_send = 0.0
    last_log_tick = -100

    try:
        ws.send_json(
            {
                "type": "join_as_ai",
                "roomId": room_id,
                "team": args.team,
                "slot": args.slot,
                "name": args.name,
            }
        )
        while True:
            if args.max_seconds > 0 and (time.monotonic() - start_ts) >= args.max_seconds:
                print(f"[PyAI] 已运行 {args.max_seconds}s，主动退出")
                break
            msg = ws.recv_json()
            if msg is None:
                print("[PyAI] 服务端关闭连接")
                break
            mtype = msg.get("type")
            if mtype == "ai_joined":
                print(f"[PyAI] 接入成功: {msg['playerId']} ({msg['role']}) @ {msg['roomId']}")
            elif mtype == "error":
                print(f"[PyAI] 服务端错误 [{msg.get('code')}]: {msg.get('message')}")
            elif mtype == "ai_observation":
                now = time.monotonic()
                if now - last_send < 0.036:
                    continue
                last_send = now
                action = compute_decision(msg)
                ws.send_json(action)
                tick = msg.get("tick", 0)
                if tick - last_log_tick >= 180:
                    last_log_tick = tick
                    s = msg["self"]
                    b = msg["ball"]
                    sc = msg["score"]
                    print(
                        f"[PyAI {args.name}] phase={msg['phase']} t={msg['matchTimeRemaining']:.1f}s "
                        f"score={sc['red']}:{sc['blue']} pos=({s['x']:.1f},{s['z']:.1f}) "
                        f"ball=({b['x']:.1f},{b['z']:.1f}) act={action['action']}"
                    )
    except KeyboardInterrupt:
        print("\n[PyAI] 收到中断信号，退出")
    finally:
        ws.close()


if __name__ == "__main__":
    main()
