# 共享流量：写程序要知道的

给改程序的人。它怎样工作、为什么选这种做法，先看[这里](share-mobile-data.md)；各部分之间说什么、什么时候叫醒手机、所有的数字，写在 [PROTOCOL.md](../call-bridge/PROTOCOL.md#sharing-mobile-data) 里，这里不重复。下面是安卓、Caddy 和代理软件自己的脾气，不知道就会写错。

## 1. 给设备的代理

[`proxy.js`](../call-bridge/server/public/proxy.js) 只给一个代理：一份参数，和一个链接。不分用的是哪个软件，也不带规则，规则由主人[自己写](share-mobile-data.md#设备上的规则)。

- **链接**照 Trojan 通行的写法：`trojan://密码@服务器:端口?security=tls&type=ws&path=%2Fshare#名称`。IPv6 地址在链接里有方括号，在参数里没有。mihomo 1.19.29 和 Clash Verge 2.5.2 都读得懂，不过只有前一个会写上 `udp: true`。
- **Surge** 里照参数写成一行：`名称 = trojan, 服务器, 端口, password=密码, ws=true, ws-path=/share`，用 6.12 的 `surge-cli --check` 查过。
- **名称用手机的名字。** 有两台手机的人要有两个名称：名称一样的话，整份配置 Surge 和 Clash 都不认。
- **里面没有证书的指纹**：发给 IP 地址的证书大约 6 天换一次，每次都是新的密钥。
- **UDP 一行看手机上的 App**：只有知道它不会才写「不支持」，那是没有公开发布过的 3.3，只会 TCP。服务器重启以后还没有听它说过的，也写「支持」。Surge 的 Trojan 自己就会 UDP，没有开关；Clash 的要有 `udp: true`。

## 2. 安卓

### 2.1 服务和进程

- `SyncService` 的类型写 `remoteMessaging|specialUse`，带上说明用途的 `<property>`；主人打开共享以后，`startForeground` 才用后一个类型。
- 干活的 `ShareService` 在进程 `:share` 里，用的时候由 `SyncService` 绑定（`BIND_AUTO_CREATE`，不加降低优先级的标志）。被前台服务绑定的进程和它一样重要，锁屏后也能联网。
- `App.onCreate` 在每个进程里都会跑。崩溃处理只在主进程里装，不然 `:share` 一崩就写下 `crashed_at`，主进程下次启动时，短信同步会停到 2 小时以后。
- `:share` 里不碰 `Settings`、`Web`、`Store`、`Calls`。`SharedPreferences` 不支持多个进程，`:share` 一写，就可能用旧内容盖掉整个文件，连配对的令牌都会换回旧的。
- 两个进程之间只用 `oneway` 的调用，由 `:share` 把状态和用量推过来。同步循环只读手里最后一份，不去问它：在那里等一个卡住的进程，短信就一直停着。主进程里和 `:share` 打交道的地方，包括回调，都接住异常：它刚死时调用会抛 `DeadObjectException`，没接住就是主进程崩溃，短信同步停 2 小时。
- `:share` 崩了，不能留着旧的绑定等它回来：两分钟里崩第二次，系统要过 30 分钟才再启动它。所以马上解绑，过两分钟再重新绑定。这两分钟系统只在手机醒着时数，所以一直拿着唤醒锁。
- 唤醒锁从主进程见到新编号起就拿，到 `:share` 有了自己的为止。同步循环的那把，在下一次请求发出去以后就放了，那时 `:share` 还没启动好，手机会在半路睡着。锁都带超时，用着就续。
- 安卓 13 起，没有通知权限，通知栏里就看不到「停止」。系统面板里的「停止」是另一回事，它结束整个 App，短信同步也停。

### 2.2 申请蜂窝网络

- `requestNetwork`，`TRANSPORT_CELLULAR` 加 `NET_CAPABILITY_INTERNET`，只要清单里有 `CHANGE_NETWORK_STATE`，不用 root，也不用问主人。不设超时：超时以后申请就没了。只在 `SyncService` 已经是前台服务以后才申请，不然开着「流量节省程序」时，系统会悄悄加上「不计费」的条件，永远等不到。
- 移动数据关着、没有卡、飞行模式时，它什么回调都不给。所以先看三样：`Settings.Global.AIRPLANE_MODE_ON`、`SubscriptionManager.getDefaultDataSubscriptionId()`、`TelephonyManager.isDataEnabled()`。有一样不行就不申请，马上报 `no_mobile`。
- 一个 App 同时最多 100 个申请，所以重新申请以前，先撤掉上一个。
- **蜂窝断了再来，是一个新的 `Network` 对象**，旧的再也绑定不上。要用 `onAvailable` 最近给的那个。
- 漫游看拿到的这个网络有没有 `NET_CAPABILITY_NOT_ROAMING`，每次 `onCapabilitiesChanged` 都看，不看设置里那张卡。现在是哪张卡，看 `SubscriptionManager.getActiveDataSubscriptionId()`。
- 报 `ready` 以前，先用一条绑定了蜂窝的连接真的走一遍 `/share/whoami`。只有 IPv6 的卡刚拿到网络时还连不到 IPv4，要等系统查出转换用的前缀，所以不通就每秒再试，`onLinkPropertiesChanged` 来了也马上再试。
- **没有信号、流量用完时，系统照样留着蜂窝网络**，不给 `onLost`。所以连着三个网站打不开，就再走一遍 `/share/whoami`，一分钟最多一次。走不通的话，网络没有 `NET_CAPABILITY_NOT_SUSPENDED` 报 `no_signal`，有就报 `blocked`。
- **绑定得到 `EPERM` 有两种意思**：VPN 不让绕开，或者这个网络已经没了。`ConnectivityManager.getNetworkCapabilities(network)` 是 `null` 就是后一种，不能报成 `vpn`。
- 只开了「屏蔽未使用 VPN 的所有连接」时，绑定成功，但连不上，报的是 `blocked`。
- 想排除运营商的 VCN，可以在申请时用 `TelephonyNetworkSpecifier` 写明现在上网的那张卡，系统换了卡再重新申请。在一台手机上试过能申请到；有 VCN 的运营商没有试过，程序里没有这样做。

### 2.3 去网站的连接

`Socket()` → `network.bindSocket()` → `network.getAllByName()` → 检查地址 → `connect()` → 核对网卡。

- **必须先绑定再查域名。** 网络不见了或者被 VPN 挡住时，查域名不报错，会悄悄改用别的网络；先绑定就会先失败。所以也不能用 `Network` 自带的 socket 工厂里带域名的那个方法，它是先查后绑；也不能用 OkHttp。
- `Socket()` 会去问系统的代理设置，所以写成 `Socket(Proxy.NO_PROXY)`。
- 查到几个地址就一个一个试，每个都新建一条、重新绑定，因为 `connect()` 失败的 `Socket` 已经关了。再绑定时失败，说明查域名时网络可能已经没了，查到的也扔掉。
- `getAllByName()` 没有时间限制，也打断不了，所以另外计时，到点就答「超时」。
- 一个 App 的几个进程加起来，同时最多查 256 个域名，再多的马上失败。蜂窝上的 DNS 不回答时，一个要卡 20 到 45 秒。所以网站最多用 192 个，剩下的留给短信，不然转发会晚到。
- 不能去的端口和地址在 `Addresses.kt` 里。连 0.0.0.0 就是连手机自己，绑定了蜂窝也一样。NAT64 的地址（64:ff9b::/96 和 `LinkProperties.getNat64Prefix()`）取出里面的 IPv4 再查。
- 核对网卡，不核对地址：`NetworkInterface.getByInetAddress(socket.localAddress)` 的名字，必须是这个网络的 `LinkProperties.getInterfaceName()`，或者 `v4-` 加上这个名字（只有 IPv6 的卡用它转 IPv4）。
- 每条连接的线程接住所有异常，不只是 `IOException`：系统不让用网络时，`getAllByName()` 抛的是 `SecurityException`。

### 2.4 UDP

一条连接一个 `DatagramSocket`，绑定，不 `connect()`，所以设备上的一个端口能和很多地址说话。去哪里要查、域名在哪里查，和上面一样。

- **没有 `connect()` 就问不到它走哪块网卡。** 所以每遇到一个新地址，另外开一个，绑定，`connect()` 到那里，看它的 `localAddress` 在哪块网卡上。这样什么也不会发出去。查过的记住，最多 1000 个。
- **只收问过的地址的回答。** 绑定到蜂窝以后，这个端口在 Wi-Fi 上也收得到。在两台手机上试过：同一个 Wi-Fi 里的人往它发的，都到了手机，由我们扔掉。
- **发不出去的当成丢了**，UDP 本来就这样。`EPERM` 和 `EACCES` 不一样：是系统不让这个 App 用网络，要断开，并且重新检查蜂窝。
- **回答超过 8192 字节的扔掉。** mihomo 收到更长的，会断开整条连接。
- **回答里写 IP 地址，不写域名**，设备问的是域名也一样。最早的 Trojan 服务器就是这样，mihomo 收到域名会断开。
- **查域名另开一个线程。** 一次查询可能要几十秒，不能让发往别处的数据跟着等。发往这个域名的先存着，所有的加起来最多 64 KB。
- 一个线程在 `receive()` 里等着时，别的线程只能调 `send()` 和 `close()`，别的方法大多要等同一把锁。

### 2.5 连服务器的连接

- 绑定到「不是 VPN 的最好的网络」。短信同步自己没有绑定，开着 VPN 就经过 VPN，所以短信通，不代表这里也通。
- 先建普通的 `Socket`，连上以后再套 TLS：`createSocket(raw, host, port, true)`，设 `endpointIdentificationAlgorithm = "HTTPS"`，握手成功以后才发 `Authorization`。不设的话，`SSLSocket` 只查证书是不是可信机构发的，不查是不是发给这个地址的，路上的人拿一张别的正常证书就能冒充服务器。
- 要断的时候先关底下那条，再关 TLS。`SSLSocket.close()` 会先写一段告别的数据，设备那头停住不收时，它会一直卡着，「停止」就不灵。
- 空连接也要一直读着，读到结束就整条关掉。空了两分钟的换成新的，一秒最多换一条：路上的路由器可能已经忘了它，两头都不会知道。有的路由器不到一分钟就忘，所以 15 秒没有开过新的，就再多开一条，中转程序总是先用最新的那条。
- 每条连接两个线程，栈设小一点。200 条同时用，在 Redmi K60 Pro 上是 440 个线程，130 到 160 MB。名字是 `ConscryptStatsL…` 的线程不是我们的：安卓每做一次 TLS 握手起一个，约 30 秒后自己消失。

### 2.6 换上网的卡

App 里是 `SimChoice`，打电话的程序里是 `SimSwitch`。

- **换卡是两步，顺序不能反。** 先 `SubscriptionManager.setDefaultDataSubId(sub)`（隐藏的方法，要用反射），系统会顺手关掉别的卡的移动数据，但不会打开新卡的；所以再对新卡调 `TelephonyManager.setDataEnabledForReason(DATA_ENABLED_REASON_USER, true)`。系统自己的「设置」也是这样做的。换回去同样要两步。
- 要的权限是 `MODIFY_PHONE_STATE`，`adb shell` 有，普通 App 拿不到。不要用 `service call isub 编号`：编号每个版本都不一样，会调到别的方法上去。
- `setPreferredDataSubscriptionId` 是临时换的，普通的第二张卡用不了。
- 有的第三方系统会记着主人上次给哪张卡打开了流量（全局设置里的 `user_preferred_data_sub`），手机一重启就换回那张，却不打开它的流量，两张卡就都没有流量了。所以换卡时把这个记录删掉。会不会这样，看 `cmd overlay lookup android android:bool/config_voice_data_sms_auto_fallback`：`false` 的不会，Redmi 上的 LineageOS 24 就是 `false`。
- **用 `TelephonyNetworkSpecifier` 指明新卡来申请网络。** 普通 App 申请不到不上网的那张卡，所以等到了，就说明系统真的换过去了；不指明的话，拿到的可能还是旧卡的。
- `getDefaultDataSubscriptionId()` 是设置里写的，换完马上就变。`getActiveDataSubscriptionId()` 是真正在用的，晚一点才跟上，开着「自动切换移动数据网络」时还会和前一个不同。
- App 刚更新完，打电话的程序可能还是旧的。它不认识的 Binder 调用返回 0，不抛异常，所以 0 不能当「做到了」。
- **换回来不能靠 App。** 新卡上不了网、又没有 Wi-Fi 时，谁也通知不了它。所以由打电话的程序自己计时，App 的进程一退出（`Contact` 的 `gone`）就不再等。试用前后是哪两张卡记在一个文件里，它自己死了，不管隔多久再启动，都先换回去。
- **换回来要看到结果才算数。** 两个方法都返回得早，移动数据的开关晚一点才动。新卡在试的时候掉了，系统会自己改用原来那张，却不打开它的流量，手机就没有网了。所以不能因为「现在用的已经不是新卡」就当有人在手机上换过。`SimSwitch` 隔几秒看一次，系统说原来的卡在用、流量也开着，才算完，不设次数上限。只有用的是第三张卡时，才是主人自己换的，那就不动它。
- 打电话的程序自己退出时（主人关掉「打电话」，App 被强行停止），`calls.sh` 不再启动它。所以它在 `quit` 里先换回去，这时不等通话结束。头一秒里看到的不算数：系统还没开始办刚交代的事，看上去就像已经换回去了。

## 3. 服务器

### 3.1 中转程序

`server/share/relay.js`，用自己的用户和 `callbridge-share.service`。

- `PrivateNetwork=yes`、`RestrictAddressFamilies=AF_UNIX`：它没有网络，只有 Unix socket。没有数据目录。`MemoryMax` 和比主程序低的 `CPUWeight`。
- 不能做成主程序的子进程，不然它超出内存会把主程序一起带下去。
- **手机换了网络，UDP 的旧连接要由它断开。** 用 TCP 时没有回答，设备发一会儿就停了，30 秒没有数据就能断开；用 UDP 时设备照样一直发，Clash 也就一直留着这条死掉的连接。所以手机从别的网络连上来以后，旧的 UDP 连接只看手机那一边：3 秒没有声音就断开，设备发下一份数据时会另开一条。Wi-Fi 没断、只是路由器重新拨号的，手机自己不知道，正在用的连接（TCP 也是）要等设备或系统放弃，最长约 15 分钟；新开的不受影响。
- `caddy.service` 和 `callbridge.service` 各加一个 drop-in `SupplementaryGroups=callbridge-share`，只在打开时安装，因为组不存在时服务起不来。不要反过来把中转程序的用户放进 `callbridge` 组：那样它读得到 `callbridge.env` 里的密钥。

### 3.2 Caddy

- `stream_close_delay` 不是为了保住连接：改配置时 Caddy 会重启，连接都断，设备和手机自己重连。要它是因为 Caddy 停下来时会给每条 WebSocket 发一个关闭消息，遇到一台已经不读数据的设备就一直等，这段时间网页和短信也连不上。实测停下来要 5 秒，加上它是 3 毫秒。
- `grace_period` 也为停下来：手机总有一条 `/device/sync` 在等着，不设的话 Caddy 一直等它结束，到 90 秒才被 systemd 强行关掉，这段时间网页打不开。
- 一边结束时，Caddy 只把这一边的结束传过去。中转程序要听 `end`，只等 `close` 是等不到的。
- 一边结束以后，另一边还在说的要继续收下来扔掉，不能马上关门：Caddy 往一个方向写不进去，就把另一个方向还在路上的也扔了，传输的结尾会丢。
- 不要用 HTTP/2 的长请求运数据：Go 的服务器给整条连接只有 1 MiB 的窗口，一个停住就全停；Caddy 还会在 60 秒没有数据时切断。

### 3.3 部署

- 重启中转程序要放在 `deploy.sh` 里，在 `ln -sfn` 换好版本以后：`install.sh` 跑的时候链接还指着上一版，在那里重启，跑的是旧程序。退回上一版时，也要一起重启它。
- 关掉以后要停掉中转程序：主程序不再连它，它手里的旧名单还在，删掉的设备就还能用。

## 4. 检查

打勾的试过，括号里是在哪里试的。「Mac」是正式的服务器程序、正式的 Caddy、Clash 的内核，和一台模拟的手机。

走蜂窝：

- [x] Wi-Fi 开着，设备查到的出口地址是运营商的，和 Wi-Fi 的不同。（Redmi，没有 root 的 Pixel）
- [x] 关掉移动数据就打不开，任何时候都查不到 Wi-Fi 的地址；下载到一半关掉，马上断。（Redmi）
- [x] VPN 软件开着：允许绕开的能用，不允许的报 `vpn`。（Redmi、Pixel；不允许的那种，只用一个试验的小程序在 Redmi 上试过）
- [ ] 「屏蔽未使用 VPN 的所有连接」打开时报 `blocked`。
- [ ] 没有 Wi-Fi 时能用，用量按两倍记。（Mac 上试过，手机上没有）
- [ ] APN 的协议改成只用 IPv6，再试一遍。

UDP：

- [x] 出口和走 TCP 时一样，是运营商的，和 Wi-Fi 的不同。（IPv4 在两台手机上，IPv6 在一台上）
- [x] 一个端口和几个地址说话，都有回答。40 个端口同时用，也都有。（Redmi）
- [x] 每秒 50 个，连着 10 秒，全部回来。（Redmi）
- [x] QUIC 能通。（Redmi、Pixel，用 mihomo 自己的 DNS over HTTP/3）
- [x] 数据里写的是域名，也能到，在手机的蜂窝网络上查。（Redmi、Pixel）
- [x] 关掉移动数据，马上没有回答，也不改走 Wi-Fi；再打开，不到 2 秒恢复。（Redmi）
- [x] 去不了局域网和手机自己。同一个 Wi-Fi 里的人往手机的端口发的，到不了设备。（Redmi、Pixel）
- [x] 域名还在查的时候，同一个端口发往别处的不用等。（Redmi、Pixel）
- [x] 正在用的时候手机断开，1.5 秒以后从别的网络连回来：3.4 秒时数据接着通，同一个程序不用重新开始。（Mac）
- [x] 手机上的 App 还不会 UDP 的（3.3），UDP 被拒绝，也不叫醒手机，TCP 照常。（Mac）
- [ ] 真的打一通视频电话，玩一局网络游戏。

换上网的卡（Redmi 上只插着一张卡，选的就是正在用的那张，所以什么也没有变；服务器开在旁边的 Mac 上，手机经过数据线连它。Pixel 里有两张卡，是真的换）：

- [x] 用脚本选了以后，系统接受这个设置，App 拿到指明这张卡的网络，服务器有了回答，留下。（Redmi，一共 1 秒）
- [x] 服务器不回答：一分钟后换回去，报 `blocked`。（Redmi）
- [x] App 在试的时候被关掉：打电话的程序 1 秒内发现，换回去；App 再起来时报 `crashed`。（Redmi）
- [x] 打电话的程序在试的时候被关掉：再启动时先换回去，5 秒后确认换好了，删掉记录的文件。（Redmi）
- [x] 连着 Wi-Fi，在网页上换成另一张卡，再换回来：新卡都连上了服务器，留下；两张卡的信号没有断。（Pixel，2 秒多和 6 秒多）
- [ ] 没有 Wi-Fi，真的换成另一张卡，再换回来。
- [ ] 换的那几秒里有电话打来；换好以后两个号码的电话和短信都照常。
- [ ] 换成一张不能上网的卡，没有 Wi-Fi：手机自己换回来，网页上写着原因。

设备上：

- [x] 网页给的链接能导入、连得上；两台手机的两个链接，各走各的。（Mac）
- [ ] 照[设备上的规则](share-mobile-data.md#设备上的规则)写成整台都走手机，做 UDP、IPv6、ping 和 DNS 的泄漏测试，都看不到设备自己网络的地址。
- [x] 手机断开时，设备上仍能打开自己服务器的网页，看到原因。（Mac）

不许去、不许用：

- [x] 去不了局域网、手机自己和运营商内网的地址，用域名指过去也不行。端口 25 连不上。（Redmi，Mac；局域网和手机自己，在 Pixel 上也试过）
- [x] 删除设备，正在用的连接马上断，再也连不上。停用一个用户，他的设备也一样。移除手机再重新配对，旧密码不能用。（Mac）
- [x] 用到上限就停，网页写明原因；这时重启主程序或中转程序，也不会多给。过了零点，不用重启就恢复。（Mac）
- [x] 服务器换成一张发给别的地址的证书，手机连不上，也没有把 `key` 发出去。（Redmi，Mac）

坏了以后：

- [ ] 手机锁屏一夜，第二天第一次打开网页，几秒内能通。（Redmi 上关着屏幕试过一小时，都在 0.5 秒以内）
- [ ] 手机在使用中离开 Wi-Fi、再回来：新打开的网页几秒内能通；离开时正在下载的，最多停 30 秒就断开。（Mac 上试过，手机上没有）
- [x] 设备把下载暂停，再按手机上的「停止」，连接马上断。（Redmi，Mac）
- [x] 让 `:share` 崩溃，短信的同步照常，过两分半钟共享自己恢复；刚恢复就再崩一次，也一样。（Redmi）
- [x] 移动数据关着，设备一直在试；一个网页同时开 40 条连接，连着打开二十个：都不让短信的收发变慢。（Mac）
- [x] 分别重启主程序、中转程序和 Caddy，短信电话照常，共享自己恢复；一边先结束的连接也要试。（Mac）

多的时候：

- [ ] 边下载边打电话，通话不受影响。（Mac 上试过降到 2 Mbit/s，没有真的打过）
- [x] 200 条连接同时用，都能通，手机的内存和线程数正常。（Redmi）

## 5. 依据

安卓的都看的是 `android17-release`，一部分也看了 `android12-release`。

- 绑定和查域名：[NetworkController.cpp](https://android.googlesource.com/platform/system/netd/+/refs/heads/android17-release/server/NetworkController.cpp)，[Network.java](https://android.googlesource.com/platform/packages/modules/Connectivity/+/refs/heads/android17-release/framework/src/android/net/Network.java)
- 「流量节省程序」和 IPv4 转换：[ConnectivityService.java](https://android.googlesource.com/platform/packages/modules/Connectivity/+/refs/heads/android17-release/service/src/com/android/server/ConnectivityService.java)，[Nat464Xlat.java](https://android.googlesource.com/platform/packages/modules/Connectivity/+/refs/heads/android17-release/service/src/com/android/server/connectivity/Nat464Xlat.java)
- 没有网络时不回调、临时换卡：[DataNetworkController.java](https://android.googlesource.com/platform/frameworks/opt/telephony/+/refs/heads/android17-release/src/java/com/android/internal/telephony/data/DataNetworkController.java)，[PhoneSwitcher.java](https://android.googlesource.com/platform/frameworks/opt/telephony/+/refs/heads/android17-release/src/java/com/android/internal/telephony/data/PhoneSwitcher.java)
- VCN：[VcnGatewayConnection.java](https://android.googlesource.com/platform/packages/modules/Connectivity/+/refs/heads/android17-release/Vcn/service-b/src/com/android/server/vcn/VcnGatewayConnection.java)
- 进程和前台服务：[进程的重要性](https://developer.android.com/guide/components/activities/process-lifecycle)，[前台服务的类型](https://developer.android.com/develop/background-work/services/fgs/service-types)，[`SharedPreferences` 不支持多个进程](https://developer.android.com/reference/android/content/SharedPreferences)
- TLS：[要自己核对地址](https://developer.android.com/privacy-and-security/security-ssl)，[关闭时会先写数据](https://android.googlesource.com/platform/external/conscrypt/+/refs/heads/android17-release/common/src/main/java/org/conscrypt/ConscryptEngineSocket.java)
- 0.0.0.0 就是自己：[route.c](https://raw.githubusercontent.com/torvalds/linux/v6.12/net/ipv4/route.c)，[不通公网的 IPv4 地址](https://www.iana.org/assignments/iana-ipv4-special-registry/)
- Caddy：[转发](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)，[升级以后怎样传](https://raw.githubusercontent.com/caddyserver/caddy/v2.11.9/modules/caddyhttp/reverseproxy/streaming.go)，[停不下来的问题](https://github.com/caddyserver/caddy/issues/8308)，[60 秒没有数据就切断](https://github.com/caddyserver/caddy/issues/8595)，[6 天的证书](https://letsencrypt.org/docs/profiles/)
- UDP：[Trojan 怎样装](https://trojan-gfw.github.io/trojan/protocol)，[最早的服务器](https://raw.githubusercontent.com/trojan-gfw/trojan/master/src/session/serversession.cpp)，[mihomo 的做法](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.29/transport/trojan/trojan.go)和[什么时候断开](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.29/tunnel/connection.go)，[sing-box 1.14 的 FakeIP](https://raw.githubusercontent.com/SagerNet/sing-box/v1.14.0/route/fakeip_conn.go)，[Xray 换域名的地方](https://raw.githubusercontent.com/XTLS/Xray-core/main/common/buf/override.go)，[Surge 的 UDP](https://manual.nssurge.com/policies/udp.html)
- 代理软件怎样读链接：[mihomo](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.29/common/convert/converter.go)，[Clash Verge](https://raw.githubusercontent.com/clash-verge-rev/clash-verge-rev/v2.5.2/src/utils/uri-parser/trojan.ts)
