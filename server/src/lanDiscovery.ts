import dgram from 'node:dgram';
import os from 'node:os';
import { GAME_CONFIG } from '@lan-soccer/shared/config';

export interface LanServerBeacon {
  service: 'lan-soccer-3d';
  host: string;
  port: number;
  roomCount: number;
  timestamp: number;
}

/** 判断是否为虚拟/桥接/VPN 网卡（如 macOS bridge0、utun4、awdl0、docker0），局域网其他设备通常无法直连。 */
function isVirtualInterface(ifaceName: string): boolean {
  return /^(bridge|utun|awdl|llw|lo|docker|veth|vmnet|vboxnet|tailscale|tun|tap|virbr|anpi)/i.test(
    ifaceName,
  );
}

/** 获取本机所有非回环 IPv4 局域网地址（优先真实 Wi-Fi / 有线物理网卡，过滤 169.254 链路本地地址）。 */
export function getLocalLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const physical: Array<{ name: string; ip: string }> = [];
  const fallback: Array<{ name: string; ip: string }> = [];

  for (const [name, list] of Object.entries(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (
        info.family === 'IPv4' &&
        !info.internal &&
        !info.address.startsWith('169.254.')
      ) {
        if (isVirtualInterface(name)) {
          fallback.push({ name, ip: info.address });
        } else {
          physical.push({ name, ip: info.address });
        }
      }
    }
  }

  const rankItem = (item: { name: string; ip: string }): number => {
    // 常见真实 Wi-Fi / 有线网卡（en0/en1/eth0/wlan0）最高优先
    const nicScore = /^(en0|eth0|wlan0)$/i.test(item.name)
      ? 0
      : /^(en\d+|eth\d+|wlan\d+|wlp|enp)/i.test(item.name)
        ? 10
        : 20;
    const ipScore = item.ip.startsWith('192.168.')
      ? 0
      : /^172\.(1[6-9]|2\d|3[01])\./.test(item.ip)
        ? 1
        : item.ip.startsWith('10.')
          ? 2
          : 3;
    return nicScore + ipScore;
  };

  physical.sort((a, b) => rankItem(a) - rankItem(b));
  fallback.sort((a, b) => rankItem(a) - rankItem(b));

  // 有真实物理网卡时将其排在前面，同时保留去重后的全部非虚拟地址；仅在无物理网卡时退回虚拟地址
  const chosen = physical.length > 0 ? physical : fallback;
  const unique = [...new Set(chosen.map((c) => c.ip))];
  return unique.length > 0 ? unique : ['127.0.0.1'];
}

export interface LanDiscoveryHandle {
  stop: () => void;
}

/**
 * 启动局域网 UDP 广播与探测响应服务：
 * - 每 2 秒向 255.255.255.255:41234 发送服务信标
 * - 收到 DISCOVER_LAN_SOCCER 探测包时立即单播回复服务地址
 * - 若端口占用或受沙箱限制则静默降级，不影响核心 WebSocket 服务
 */
export function startLanDiscovery(
  serverPort: number,
  getRoomCount: () => number,
): LanDiscoveryHandle {
  const discoveryPort = GAME_CONFIG.network.lanDiscoveryPort;
  let socket: dgram.Socket | null = null;
  let timer: Timer | null = null;

  const buildPayload = (): Buffer => {
    const primaryHost = getLocalLanAddresses()[0] ?? '127.0.0.1';
    const beacon: LanServerBeacon = {
      service: 'lan-soccer-3d',
      host: primaryHost,
      port: serverPort,
      roomCount: getRoomCount(),
      timestamp: Date.now(),
    };
    return Buffer.from(JSON.stringify(beacon));
  };

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => {
      // 局域网 UDP 广播为可选增强能力，权限或端口冲突时静默停止广播
      stop();
    });
    socket.on('message', (msg, rinfo) => {
      if (msg.toString('utf8').trim() === 'DISCOVER_LAN_SOCCER' && socket) {
        const payload = buildPayload();
        socket.send(payload, rinfo.port, rinfo.address, () => {});
      }
    });
    socket.bind(discoveryPort, () => {
      if (!socket) return;
      try {
        socket.setBroadcast(true);
      } catch {
        // 忽略不支持广播的虚拟网卡
      }
      timer = setInterval(() => {
        if (!socket) return;
        const payload = buildPayload();
        socket.send(payload, discoveryPort, '255.255.255.255', () => {});
      }, 2000);
    });
  } catch {
    socket = null;
  }

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (socket) {
      try {
        socket.close();
      } catch {
        // 已关闭
      }
      socket = null;
    }
  };

  return { stop };
}
