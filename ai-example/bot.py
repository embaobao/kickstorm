#!/usr/bin/env python3
"""
Python 3 外部 AI 示例客户端（基于标准库 + websockets）。
支持与人类同等的 60Hz 观测与操控、并发冲刺、即时物理回执 (ai_action_feedback)
以及实时响应人类教练在界面下发的战术策略指令 (agent_coach_order)。

用法示例：
  python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room RM_XXXX --team blue --slot 0 --name PyStriker --hz 60
"""

import argparse
import json
import math
import time
import urllib.request
from websockets.sync.client import connect


def compute_decision(obs: dict, style: str = "balanced") -> dict:
    """支持 5 种战术风格的实时足球决策，并输出中文 thought 供前端实时显示。"""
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
                "thought": "门将大脚发动反击",
            }
        return {
            "type": "ai_action",
            "moveX": home_x - self_p["x"],
            "moveZ": target_z - self_p["z"],
            "sprint": abs(target_z - self_p["z"]) > 1.5 and self_p["sprintReady"],
            "action": "none",
            "thought": "门线封堵来球角度",
        }

    shoot_range = 19.0 if style == "attack" else (13.0 if style == "defend" else 15.5)

    # 持球进攻
    if self_p["hasBall"]:
        dist_goal = math.hypot(attack_goal_x - self_p["x"], -self_p["z"])
        opp_gk = next((o for o in opponents if o["role"] == "goalkeeper"), None)
        aim_z = -2.6 if (opp_gk and opp_gk["z"] > 0) else 2.6
        dx = attack_goal_x - self_p["x"]
        dz = aim_z - self_p["z"]

        if self_p["superReady"] and dist_goal < 21.0:
            return {
                "type": "ai_action",
                "moveX": dx,
                "moveZ": dz,
                "sprint": True,
                "action": "super_shot",
                "targetX": dx,
                "targetZ": dz,
                "thought": "满能量！释放火焰超级射门",
            }
        if dist_goal < shoot_range or phase == "penalty":
            charge = max(0.55, min(0.95, dist_goal / 16.0))
            return {
                "type": "ai_action",
                "moveX": dx,
                "moveZ": dz,
                "sprint": self_p["sprintReady"],
                "action": "shoot",
                "charge": charge,
                "targetX": dx,
                "targetZ": dz,
                "thought": f"距门 {dist_goal:.1f}m 蓄力抽射死角",
            }

        # 传控或遇拦截给队友传球
        attack_dir = 1.0 if attack_goal_x > 0 else -1.0
        nearest_opp = min(
            (math.hypot(o["x"] - self_p["x"], o["z"] - self_p["z"]) for o in opponents),
            default=99.0,
        )
        pass_threshold = 6.2 if style == "pass_and_move" else 3.2
        if nearest_opp < pass_threshold:
            for mate in teammates:
                if mate["role"] != "goalkeeper" and (mate["x"] - self_p["x"]) * attack_dir > 1.2:
                    return {
                        "type": "ai_action",
                        "moveX": mate["x"] - self_p["x"],
                        "moveZ": mate["z"] - self_p["z"],
                        "action": "pass",
                        "targetX": mate["x"] - self_p["x"],
                        "targetZ": mate["z"] - self_p["z"],
                        "thought": f"斜塞给前插队友 {mate['id']}",
                    }

        return {
            "type": "ai_action",
            "moveX": dx,
            "moveZ": dz * 0.5,
            "sprint": self_p["sprintReady"] and dist_goal > 8.5,
            "action": "none",
            "thought": "高速盘带推进寻找射门角度",
        }

    # 无球追球与抢断
    pred_x = ball["x"] + ball["vx"] * 0.16
    pred_z = ball["z"] + ball["vz"] * 0.16
    dist_ball = math.hypot(ball["x"] - self_p["x"], ball["z"] - self_p["z"])
    opp_carrier = next((o for o in opponents if o["hasBall"]), None)
    tackle_dist = 3.2 if style == "press" else 2.6
    if opp_carrier and self_p["tackleReady"]:
        dist_carrier = math.hypot(opp_carrier["x"] - self_p["x"], opp_carrier["z"] - self_p["z"])
        if 1.0 < dist_carrier < tackle_dist:
            return {
                "type": "ai_action",
                "moveX": opp_carrier["x"] - self_p["x"],
                "moveZ": opp_carrier["z"] - self_p["z"],
                "sprint": self_p["sprintReady"],
                "action": "tackle",
                "thought": f"上抢铲断 {opp_carrier['id']}",
            }

    return {
        "type": "ai_action",
        "moveX": pred_x - self_p["x"],
        "moveZ": pred_z - self_p["z"],
        "sprint": dist_ball > 5.2 and self_p["sprintReady"],
        "action": "none",
        "thought": "高位压迫回追落点" if style == "press" else "追踪足球准备拿球",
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
    parser = argparse.ArgumentParser(description="LAN Soccer 3D Python 外部 AI（60Hz 同频操控）")
    parser.add_argument("--url", default="ws://127.0.0.1:3001/ws", help="服务端 WebSocket 地址")
    parser.add_argument("--room", default="", help="目标房间 ID（省略则自动接入首个房间）")
    parser.add_argument("--team", choices=["red", "blue"], default="blue", help="加入队伍")
    parser.add_argument("--slot", type=int, default=0, help="槽位编号（0=主力前锋）")
    parser.add_argument("--name", default="PyBot", help="AI 展示名称")
    parser.add_argument("--hz", type=int, choices=[30, 60], default=60, help="观测与控制频率")
    parser.add_argument("--max-seconds", type=float, default=0.0, help="可选自动退出秒数（0 表示不限）")
    args = parser.parse_args()

    room_id = args.room or discover_room(args.url)
    print(f"[PyAI] 正在连接 {args.url} -> 房间 {room_id} ({args.team} #{args.slot}, {args.hz}Hz)")
    start_ts = time.monotonic()
    last_send = 0.0
    last_log_tick = -180
    seq = 0
    active_style = "balanced"
    pending_immediate = None
    pending_note = ""
    min_interval = 0.017 if args.hz == 60 else 0.034

    try:
        with connect(args.url, open_timeout=10) as ws:
            ws.send(
                json.dumps(
                    {
                        "type": "join_as_ai",
                        "roomId": room_id,
                        "team": args.team,
                        "slot": args.slot,
                        "name": args.name,
                        "observeHz": args.hz,
                    }
                )
            )
            while True:
                if args.max_seconds > 0 and (time.monotonic() - start_ts) >= args.max_seconds:
                    print(f"[PyAI] 已运行 {args.max_seconds}s，主动退出")
                    break
                raw = ws.recv(timeout=2.0) if args.max_seconds > 0 else ws.recv()
                msg = json.loads(raw)
                mtype = msg.get("type")
                if mtype == "ai_joined":
                    print(f"[PyAI] 接入成功: {msg['playerId']} ({msg['role']}) @ {msg['roomId']} ({msg['tickRateHz']}Hz)")
                elif mtype == "agent_coach_order":
                    if msg.get("style"):
                        active_style = msg["style"]
                    if msg.get("immediateAction"):
                        pending_immediate = msg["immediateAction"]
                    pending_note = f"[教练指令] {msg.get('directive', '')}"
                    print(f"[PyAI] 收到实时战术调整: style={active_style} immediate={pending_immediate}")
                elif mtype == "ai_action_feedback":
                    if msg.get("outcome") not in ("moved", "executed"):
                        print(f"[PyAI 反馈 #{msg.get('seq')}] outcome={msg.get('outcome')} {msg.get('detail', '')}")
                elif mtype == "error":
                    print(f"[PyAI] 服务端错误 [{msg.get('code')}]: {msg.get('message')}")
                elif mtype == "ai_observation":
                    now = time.monotonic()
                    if now - last_send < min_interval:
                        continue
                    last_send = now
                    seq += 1
                    action = compute_decision(msg, active_style)
                    action["seq"] = seq
                    if pending_immediate:
                        action["action"] = pending_immediate
                        action["thought"] = pending_note or f"执行 {pending_immediate}"
                        if pending_immediate in ("shoot", "super_shot"):
                            action["charge"] = 0.85
                            action["targetX"] = msg["attackGoalX"] - msg["self"]["x"]
                            action["targetZ"] = -msg["self"]["z"] * 0.4
                        pending_immediate = None
                        pending_note = ""
                    elif pending_note:
                        action["thought"] = pending_note
                        pending_note = ""
                    ws.send(json.dumps(action))
                    tick = msg.get("tick", 0)
                    if tick - last_log_tick >= 180:
                        last_log_tick = tick
                        s = msg["self"]
                        sc = msg["score"]
                        print(
                            f"[PyAI {args.name}] style={active_style} phase={msg['phase']} "
                            f"t={msg['matchTimeRemaining']:.1f}s score={sc['red']}:{sc['blue']} "
                            f"pos=({s['x']:.1f},{s['z']:.1f}) act={action['action']}"
                        )
    except KeyboardInterrupt:
        print("\n[PyAI] 收到中断信号，退出")


if __name__ == "__main__":
    main()
