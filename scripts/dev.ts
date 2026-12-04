/**
 * 一键启动开发脚本：并行运行服务端 (3001) 与 Vite 前端开发服务器 (5173)，
 * 并打印局域网可访问地址，退出时统一清理子进程。
 */
import os from 'node:os';

function getLanIps(): string[] {
  const res: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal) res.push(info.address);
    }
  }
  return res.length > 0 ? res : ['127.0.0.1'];
}

const serverProc = Bun.spawn(['bun', '--watch', 'server/src/index.ts'], {
  stdout: 'inherit',
  stderr: 'inherit',
  stdin: 'inherit',
});

const clientProc = Bun.spawn(['bun', 'run', '--cwd', 'client', 'dev', '--', '--host', '0.0.0.0'], {
  stdout: 'inherit',
  stderr: 'inherit',
  stdin: 'inherit',
});

const ips = getLanIps();
console.log('===============================================');
console.log('⚽ 局域网 3D 足球开发模式启动中...');
for (const ip of ips) {
  console.log(`   前端大厅地址: http://${ip}:5173`);
  console.log(`   后端 WebSocket: ws://${ip}:3001/ws`);
}
console.log('===============================================');

const cleanup = () => {
  serverProc.kill();
  clientProc.kill();
  process.exit(0);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

await Promise.race([serverProc.exited, clientProc.exited]);
cleanup();
