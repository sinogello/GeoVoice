// What a device needs to go online through the phone: one proxy, for whatever program its owner has. What goes through it is up to the owner. No DOM.

/**
 * `name`: of the phone. Who has two needs two names: neither Surge nor Clash takes a configuration in which one stands twice.
 * `udp`: whether its app can do that, null if it has not been heard of yet.
 * @returns {{ rows: [name: string, value: string][], link: string }} the link for programs that take one, the rows for all the others
 */
export function proxy({ name, host, port, secret, udp }) {
  return {
    rows: [
      ['名称', name], ['类型', 'Trojan'], ['服务器', host], ['端口', String(port)], ['密码', secret],
      ['TLS', '开启，验证证书'], ['传输方式', 'WebSocket'], ['路径', '/share'],
      ['UDP', udp === false ? '不支持。先更新手机上的“通信中转”' : '支持。代理软件里有这个开关的，要打开'],
    ],
    link: `trojan://${secret}@${host.includes(':') ? `[${host}]` : host}:${port}?security=tls&type=ws&path=%2Fshare#${encodeURIComponent(name)}`,
  };
}
