# 铁子中转服务（tiezi-relay）部署说明

中转服务负责在设备之间实时转发剪贴板消息：电脑复制了，手机立刻能收到。
它只转发端到端加密的密文，只认令牌，不存任何内容，重启不丢东西（本来就没存）。

同步的大账本走 WebDAV，中转只是加速通道：中转不在线时同步照样工作，
重连后靠 WebDAV 自动补齐，所以中转挂一会儿没关系。

## 一、准备程序

两个办法，任选其一：

1. **用现成编译版**（在本目录 `dist/` 里）：
   - `tiez-relay-linux-amd64`：普通 VPS、x86 服务器
   - `tiez-relay-linux-arm64`：路由器、树莓派、ARM 小主机
2. **自己编译**（需要 Go 环境）：在本目录执行

   ```
   go build -o tiez-relay .
   ```

## 二、定一个令牌

令牌就是中转的门钥匙，所有设备填同一个。生成一串长随机的：

```
openssl rand -hex 24
```

自己记好，别公开。

## 三、跑起来

```
TIEZ_RELAY_TOKEN=你的令牌 ./tiez-relay -addr :8765
```

- `-addr` 是监听地址，默认 `:8765`（所有网卡）。只想绑某个 IP 就写成如 `-addr 192.168.1.2:8765`。
- 令牌也可以用 `-token 你的令牌` 参数传，但环境变量更不容易被进程列表看到。
- 验证：`curl http://服务器IP:8765/healthz` 返回 `ok` 就是活着。

正式使用建议挂成系统服务，开机自启、挂了自动拉起：

**Linux + systemd 示例**（程序放在 `/usr/local/bin/tiez-relay`）：

```ini
# /etc/systemd/system/tiezi-relay.service
[Unit]
Description=Tiezi Relay
After=network.target

[Service]
ExecStart=/usr/local/bin/tiez-relay -addr :8765
Environment=TIEZ_RELAY_TOKEN=你的令牌
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```
systemctl daemon-reload && systemctl enable --now tiezi-relay
```

**OpenWrt**：把 arm64 版传到路由器，用 procd 写个服务脚本指向它并带上令牌环境变量即可（原理同上）。

## 四、在 App 里填

电脑端和手机端都在「实时中转」设置里填：

- 地址：`ws://服务器IP:8765`（加了 TLS 的填 `wss://域名:端口`）
- 令牌：第二步定的那串

两边都填对后，设置页的连接状态会变绿。

## 五、放哪台机器

- **只在家里用**：放路由器或 NAS 上即可。注意手机出了家门就连不上它，
  出门在外要么靠 WebDAV 同步（打开 App 时补齐），要么让设备走你自己的
  远程组网（如 Tailscale）回到家里。
- **放公网 VPS**：任何地方都能连。建议加 TLS，两种做法：
  - 程序自带：`./tiez-relay -addr :8765 -cert 证书.pem -key 私钥.pem`，客户端填 `wss://` 地址；
  - 前面套一层反向代理（Nginx/Caddy 等）做 TLS 终止，程序照常跑 ws。

  内容本身是端到端密文、不怕被看，但令牌在 ws 下是明文走的，别裸奔。

## 六、常见问题

- **状态不变绿**：先 `curl` 一下 `/healthz`；再检查防火墙/安全组有没有放行端口；
  最后确认两端令牌和服务器上的是同一串（多一个空格都不行）。
- **换令牌**：改服务器上的令牌并重启服务，再把所有设备里的令牌一起换掉。
- **要不要备份**：不用。它不存数据，换台机器重新跑起来、设备重连即可。

