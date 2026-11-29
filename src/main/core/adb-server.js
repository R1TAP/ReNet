const net = require('node:net');

function serverEndpoint(env) {
  let host = env.ANDROID_ADB_SERVER_ADDRESS || 'localhost';
  let port = env.ANDROID_ADB_SERVER_PORT || '5037';
  if (env.ADB_SERVER_SOCKET) {
    const socket = /^tcp:(?:(\[[^\]]+\]|[^:]+):)?(\d+)$/.exec(env.ADB_SERVER_SOCKET);
    if (!socket) throw new Error('Windows 上的 ADB_SERVER_SOCKET 必须为 tcp:主机:端口。');
    host = socket[1] || 'localhost';
    port = socket[2];
  }
  host = host.replace(/^\[(.*)\]$/, '$1');
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('ADB 服务端口无效。');
  }
  return { host, port: Number(port), local: ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase()) };
}

function probeServer({ host, port }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let connected = false;
    let response = '';
    const deadline = setTimeout(() => fail('等待协议回复超时'), 1500);
    function complete(result, error) {
      clearTimeout(deadline);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    function fail(detail) {
      complete(null, new Error('无法读取 ADB 服务状态（' + host + ':' + port + '）：' + detail));
    }
    socket.on('connect', () => {
      connected = true;
      socket.write('000chost:version');
    });
    socket.on('data', chunk => {
      response += chunk.toString('ascii');
      if (response.length >= 4 && !response.startsWith('OKAY')) fail('收到非预期的协议回复');
      else if (response.length >= 8 && !response.startsWith('OKAY0004')) fail('版本回复长度异常');
      else if (response.length >= 12) {
        const version = response.slice(8, 12);
        if (/^[0-9a-f]{4}$/i.test(version)) complete({ version: parseInt(version, 16), address: socket.remoteAddress });
        else fail('版本回复无效');
      }
    });
    socket.on('end', () => fail('连接提前关闭'));
    socket.on('error', error => {
      if (!connected && error.code === 'ECONNREFUSED') complete(null);
      else fail(error.code || error.message);
    });
  });
}

function createAdbRunner(execute, getClientProtocol) {
  const starting = new Map();
  const failures = new Map();
  return async (adb, args, timeout) => {
    if (args[0] === 'version' || args[0] === 'kill-server') return execute(adb, args, timeout);
    const endpoint = serverEndpoint(process.env);
    const key = endpoint.host + ':' + endpoint.port;
    const clientProtocol = await getClientProtocol(adb);
    let server = await probeServer(endpoint);
    if (!server) {
      if (!endpoint.local) throw new Error('远程 ADB 服务未监听，请在服务所在主机启动。');
      if (!starting.has(key)) {
        const last = failures.get(key);
        if (last?.adb === adb && last.until > Date.now() && args[0] !== 'start-server') throw last.error;
        const start = async () => {
          try {
            // A concurrent client may have started the shared server after the first probe.
            const existing = await probeServer(endpoint);
            if (existing) return existing;
            await execute(adb, ['-P', String(endpoint.port), 'start-server'], 20000, {
              ...process.env,
              ADB_USB_LEGACY: process.env.ADB_USB_LEGACY || '1'
            });
            const ready = await probeServer(endpoint);
            if (!ready) throw new Error('ADB 服务启动后未监听配置的端口。');
            failures.delete(key);
            return ready;
          } catch (error) {
            failures.set(key, { adb, error, until: Date.now() + 10000 });
            throw error;
          } finally {
            starting.delete(key);
          }
        };
        starting.set(key, start());
      }
      server = await starting.get(key);
    }
    if (server.version !== clientProtocol) {
      throw new Error('ADB 服务协议 ' + server.version + ' 与所选程序的协议 ' + clientProtocol +
        ' 不一致。请选择与当前服务匹配的 ADB 来源。');
    }
    if (args[0] === 'start-server') return '';
    const address = net.isIPv6(server.address) ? '[' + server.address + ']' : server.address;
    // An explicit host keeps this client from auto-starting a server if the listener disappears.
    return execute(adb, ['-H', address, '-P', String(endpoint.port), ...args], timeout);
  };
}

module.exports = { createAdbRunner };
