# 安装说明

从零开始把 GeoVoice 装好。按顺序做，每一步都写着做成了是什么样子。只要短信、不打电话的，做完第 3 步就能用。

## 开始之前

先看一遍[限制](README.md#限制)、[安全与隐私](README.md#安全与隐私)和[法律提示](README.md#法律提示)。最要紧的有两条：打电话只在两台手机上试过，别的手机不一定有声音；短信和通话记录不加密地存在服务器上，所以要用自己的服务器，或者你完全信任的人的。

要准备的：

| | 要求 |
|---|---|
| 服务器 | 有公网 IPv4 的 Linux 服务器，能以 root 登录。2 核 2 GB 就够。部署脚本能直接用的是**阿里云 ECS 加 CentOS Stream 9**，别的要[改几处](#别的服务器) |
| 电脑 | 用来部署服务器，以后更新也用它。在 Mac 上试过。Linux 应该也行；Windows 请在 WSL 里做，这两种都没有试过 |
| 安卓手机 | 插着 SIM 卡，Android 12 以上，64 位。最好是一台闲置的、一直插着电的：开启打电话以后更费电，有的银行 App 也会不能用 |
| 打开网页的设备 | iPhone 用 Safari，系统要 iOS 16.4 以上；电脑用新版的 Chrome 或 Safari，Mac 也有单独的 App |

不需要域名，也不需要苹果的开发者账号。安卓手机可以一直放在家里，和 iPhone 不在同一个 Wi-Fi 也行，两边都能上网就可以。要花钱的只有服务器，和 SIM 卡本来的话费。

中间会用到三种码，不要弄混：

| | 从哪里来 | 填在哪里 |
|---|---|---|
| 12 位**登录码** | 第一个由电脑上的命令给出，以后在网页上生成 | 网页的登录页。用一次就作废 |
| 8 位**配对码** | 网页上点「添加手机」 | 安卓手机的 App 里。10 分钟内有效 |
| 6 位**数字** | 安卓手机自己显示，开启打电话时才用 | 安卓手机的通知里。关掉显示数字的窗口就作废 |

## 1 准备服务器

部署脚本假定服务器是这样的。有一条不符，就先看[别的服务器](#别的服务器)：

- 阿里云 ECS，网卡叫 `eth0`。公网 IP 是从阿里云的元数据服务读的。
- 系统是 CentOS Stream 9。它到 2027 年 5 月 31 日就不再有安全更新，在那之前要换到更新的系统，例如 CentOS Stream 10。
- 80、443 和 8080 端口没有别的程序在用，例如 nginx。
- 网址直接用 IP，不用域名。服务器在内地时，没有备案的域名会被云厂商拦下，换端口也一样；用 IP 不会被拦。不过备案的规定也包括只用 IP 的网站，只给自己用的要不要备案，请问云厂商。

下面的 `203.0.113.10` 都要换成你的服务器的公网 IP。

### 能用密钥登录

部署脚本用 SSH 密钥登录服务器，不能输密码。

创建服务器时选了「密钥对」、云控制台给过你一个 `.pem` 文件的，先在电脑上运行下面这条，文件的位置和名字换成自己的。以后每次开机，用到服务器之前都要再运行一次：

```bash
chmod 600 ~/Downloads/server.pem && ssh-add ~/Downloads/server.pem
```

在电脑上手动登录一次，问到指纹时答 `yes`。想核对的话，先在云控制台的网页终端里运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，`SHA256:` 后面应该一样：

```bash
ssh root@203.0.113.10
```

登录以后，输入 `exit` 退出来，再运行下面这条。什么都不显示就对了：

```bash
ssh -o BatchMode=yes root@203.0.113.10 true
```

显示 `Permission denied` 的话，多半是还要输密码。先把电脑的密钥加到服务器上，再试一次上面那条。电脑上还没有密钥的，先运行 `ssh-keygen`，一路回车。

```bash
ssh-copy-id root@203.0.113.10
```

给密钥设了口令的，每次开机后要先运行一次 `ssh-add`。

### 放行端口

在云控制台的安全组里放行 **TCP 80、TCP 443 和 UDP 3478**。前两个必须有。UDP 3478 让两边的语音更容易直连，要由服务器中转时也更流畅。80 端口不是网页，是中转语音用的，所以 `http://` 开头的地址打不开。

服务器自己的防火墙也要放行。用 `ssh root@203.0.113.10` 登录到服务器上，运行下面这条。显示 `success` 就对了；显示 `FirewallD is not running` 或者 `command not found`，说明没有开着防火墙，不用管：

```bash
firewall-cmd --permanent --add-port=80/tcp --add-port=443/tcp --add-port=3478/udp && firewall-cmd --reload
```

### 装 Node 和 coturn

还是在服务器上，运行：

```bash
dnf -y install epel-release && dnf -y module enable nodejs:24 && dnf -y install nodejs coturn
```

`/usr/bin/node --version` 显示的以 `v24` 开头就对了。

### 装 Caddy

它负责网页的证书。在电脑上打开 [Caddy 的发布页](https://github.com/caddyserver/caddy/releases)，下载 `caddy_…_linux_amd64.tar.gz`，解压。服务器是 ARM 的，要下载 `arm64` 的那个：在服务器上运行 `uname -m`，显示 `aarch64` 就是 ARM。

输入 `exit` 退出服务器，然后**在电脑上**把解压出来的 `caddy` 传上去。文件夹的名字换成你下载的：

```bash
scp ~/Downloads/caddy_2.11.9_linux_amd64/caddy root@203.0.113.10:/usr/local/bin/caddy
```

```bash
ssh root@203.0.113.10 'chmod 755 /usr/local/bin/caddy && /usr/local/bin/caddy version'
```

显示版本号就对了。试过的是 2.11.9。

## 2 部署

### 下载源代码

电脑上要有 git 和 [Node](https://nodejs.org)。Node 要 24 或更新的版本，它的网站上推荐的那个就行。后面的命令都在电脑上的 `call-bridge` 文件夹里运行：

```bash
git clone https://github.com/sinogello/GeoVoice.git && cd GeoVoice/call-bridge
```

### 填服务器的地址

```bash
mkdir -p private && cp settings.example private/settings
```

打开 `private/settings`，把前两项里的例子换成自己的，引号、括号和 `:=` 都留着不动。后两项不用管。

```text
: "${CB_HOST:=root@203.0.113.10}"
: "${CB_PUBLIC_IP:=203.0.113.10}"
```

`private` 文件夹里是你自己的地址和密钥，不会提交到 Git，也不要发给别人。

服务器和[第 1 步](#1-准备服务器)写的不一样的，现在照[别的服务器](#别的服务器)改那几个文件。

### 放好 Bark 的密钥

想让 iPhone 在有来电和新短信时响，才需要这一步。通知靠一个免费的 App「Bark」，服务器要用它的作者公开的密钥。运行下面这条就下载好了。现在不做也能部署，以后做了再部署一次就行。

```bash
curl -fL -o private/bark.p8 https://github.com/Finb/bark-server/releases/download/v1.0.2/AuthKey_LH4T9V5U4R_5U8LBRXG3A.p8
```

### 部署

```bash
bash deploy/deploy.sh
```

第一次最后**一定会说「网页打不开」**，因为 coturn 和 Caddy 还没有启动，这是正常的。前面几行里有「已启动 127.0.0.1:8080」和「active」，就是装好了。如果有「不能启动」，后面写着原因；两样都没有的话，在服务器上运行 `journalctl -u callbridge -n 30` 看原因。

再启动那两个：

```bash
ssh root@203.0.113.10 'systemctl enable --now coturn caddy'
```

过半分钟检查一下。回答 `ok` 就好了，不是的话见[遇到问题](#遇到问题)。

```bash
curl https://203.0.113.10/healthz
```

### 第一次登录

```bash
bash deploy/ticket.sh
```

终端里会显示一个 12 位的登录码和网址，1 小时内有效。用 iPhone 的 Safari 或者电脑的浏览器打开网址，输入登录码，点「登录」。看到「电话」「短信」「设置」三个标签就成功了。上面写着「拨号手机不在线」是正常的，因为还没有手机。

用这条命令给的登录码登录的，都是管理员，也就是你自己，不要发给别人。要给家人朋友用，就在网页上[添加用户](call-bridge/README.md#给别人用)。

## 3 装安卓手机

### 下载和安装

**三星手机**先到「设置」→「安全与隐私」→「自动拦截程序」，看看它是不是开着。开着的话装不上这个 App，「USB 调试」和「无线调试」也可能打不开，要先关掉，下面有自动开启的选项的也关掉。只收发短信的，装好以后可以再打开它；要打电话的，就一直关着。这一条来自[三星的说明](https://www.samsung.com.cn/support/mobile-devices/protect-your-galaxy-device-with-the-new-auto-blocker-feature/)和别人的经验，没有实际试过。

用手机的浏览器打开[发布页](../../releases)（`github.com/sinogello/GeoVoice/releases`），下载最新的 `.apk`，点开它安装。手机问是否允许浏览器安装未知应用时，允许。App 的名字是「通信中转」。

手机上有 Google Play 的，Play 保护机制可能会拦下它，因为这个 App 要读短信，又不是从 Google Play 来的。有「仍要安装」就点它。没有的话，不用关掉 Play 保护机制，改[用电脑安装](#用电脑安装)。

### 用电脑安装

上面那样装好了的，跳过这一段。

1. 在电脑上下载 Google 的 [platform-tools](https://developer.android.com/tools/releases/platform-tools)，解压。
2. 在手机的「设置」→「关于手机」（或「关于本机」）里连点 7 次「版本号」（或「Build 号」），「开发者选项」就出现了，在里面打开「USB 调试」。有的手机不一样：小米在「我的设备」→「全部参数」里连点「OS 版本」，还要在「开发者选项」里打开「USB 安装」；三星在「关于手机」→「软件信息」里连点「版本号」（或「编译编号」）。
3. 用数据线把手机接到电脑上，手机问是否允许 USB 调试时，点允许。
4. 把 APK 也下载到电脑上，在解压出来的文件夹里运行下面的命令，文件的位置和名字换成你自己的。显示 `Success` 就装好了。

   ```bash
   ./adb install ~/Downloads/GeoVoice-3.4.apk
   ```

   在 Windows 上，这一步不要在 WSL 里做，它看不到数据线上的手机。在解压出来的文件夹里打开 PowerShell，运行 `.\adb install $HOME\Downloads\GeoVoice-3.4.apk`。

5. 装好以后，把「USB 调试」关掉。以后开启打电话时，App 会自己打开它。

### 给权限

打开「通信中转」，滑到最下面的「权限与后台运行」：

- 点「授予短信和电话权限」，都选允许。
- 点「不限制电池优化」，选允许。
- 小米手机还要点「小米：自启动管理」，在里面打开本 App；再到系统的短信设置里关闭「验证码保护」。

手机说「系统已拒绝…」，或者权限的开关是灰色的，就点「打开应用设置」→ 右上角 ⋮ →「允许受限制的设置」，再回来点一次「授予短信和电话权限」。菜单里没有这一项的话，先点一次「授予短信和电话权限」，被手机拒绝过一次以后它才会出现。

### 连接网页

1. 在网页上点「设置」→「手机」→「添加手机」，会显示服务器地址和 8 位数字。
2. 在「通信中转」的「网页（GeoVoice）」一栏填上地址和这 8 位数字，点「连接」。手机问到权限时都点允许。

网页上出现「已连接：」和手机的名字，App 最上面写着「一切就绪」，就成功了。Android 17 上，下面会多一行 ℹ️，说有两种格式的验证码短信收不到，这是正常的。只看到「✅ 已连接」还不够，可能还差权限。

### 试一条短信

用别的手机给它发一条，几秒后网页的「短信」里就会出现。

这里只收得到普通短信。用 Google「信息」App 的手机，要在那个 App 的设置里关闭「RCS 聊天」，不然别人用 RCS 发来的收不到。还有哪些收不到，见[收不到的短信](app/README.md#收不到的短信)。想同时转发到 Telegram，见[Telegram](app/README.md#telegram)。

## 4 开启打电话

只要短信的，跳过这一步。

开启之前先想好：

- 手机的「USB 调试」会一直开着，有的银行 App 会因此不能用，对安全也有影响，见[安全与隐私](README.md#安全与隐私)。手机一定要设锁屏密码。
- 以前允许过调试这台手机的电脑，以后就一直能连上它。不想这样的话，先在「开发者选项」里点「撤消 USB 调试授权」（Android 17 上叫「撤销 adb 调试授权」）。
- 手机不会深度睡眠，更费电。

### 配对一次

手机上还没有「开发者选项」的，先照[用电脑安装](#用电脑安装)的第 2 条，连点 7 次「版本号」，让它出现。小米、OPPO、一加、realme 和魅族的手机，接着做好[多出来的一步](app/README.md#有的手机要多做一步)，再往下做。

手机连上 Wi-Fi，在「通信中转」的「打电话」一栏点「开启」，看过说明后点「继续」。手机问能不能发通知时，点允许。然后照 App 里写的做：

1. 点「打开开发者选项」，找到「无线调试」，点这几个字进去，把开关打开。
2. 手机问「要允许通过此网络进行无线调试吗？」时，**先勾上「始终允许通过此网络进行调试」，再点「允许」**。
3. 点「使用配对码配对设备」（Android 17 上是「输入配对码配对设备」），手机会显示 6 位数字。
4. 不要离开那个页面。从屏幕左上角往下划，打开通知栏，在「输入 6 位配对码」那条通知上点「填写配对码」，填进数字，发送。点通知的其他地方没有反应，这是正常的。

一分钟以内，通知变成「✅ 可以打电话了」，App 里写着「✅ 已开启」，就成功了。写着「还差一步」的，是漏勾了「始终允许」：点「重试」，手机会再问一次。

### 试声音

1. **回声测试**：在网页的「设置」→「手机」里，点那台手机下面的「回声测试」。浏览器问能不能用麦克风时，点允许。说句话，大约 1 秒后听到自己的声音，说明网页、服务器和手机之间通了。这一步还没有用到 SIM 卡。
2. **打一通真的电话**：在「电话」里输入家人的号码，或者你自己的另一个号码，点绿色按钮。不要打给正开着这个网页的 iPhone：电话一进来，系统就会停掉网页的麦克风。有几个号码的，第一次要先在按钮下面的「选择号码」里选一个。接通以后两边都说句话，**两边都听得到，这台手机才算能用**。有一边听不到，多半是这个型号不行，见[限制](README.md#限制)。

### 重启一次试试

重启手机，解锁，连上 Wi-Fi，等两分钟。网页的「电话」上面又写着「拨号手机在线」，就全部好了。

以后只要记住三件事：手机重启后，要解锁一次、连一次 Wi-Fi；不要关掉「USB 调试」和「开发者选项」；不要「强行停止」这个 App。

## 5 让 iPhone 响铃

要先在电脑上[放好 Bark 的密钥](#放好-bark-的密钥)，再运行一次 `bash deploy/deploy.sh`，不然网页的「设置」里没有「Bark 推送」这一行。第一次部署之前就放好了的，不用再运行。

然后照[接电话](call-bridge/README.md#接电话)做。做完后把 iPhone 锁上屏，让人打那台安卓手机的号码，iPhone 会响，点通知就能接。短信的通知也从这里来。

## 6 装 Mac App

需要 macOS 14 以上。只在苹果芯片的 Mac 上试过，Intel 的应该也行。

1. 用 Mac 的浏览器打开[发布页](../../releases)，下载 `GeoVoice-Mac-….zip`，解压，把里面的 GeoVoice 拖进「应用程序」文件夹。**先拖进去，再打开。**
2. 打开它。macOS 会拦下来，说 Apple 无法验证它是否包含恶意软件。这是因为它没有经过苹果的公证，公证要付费的开发者账号。点「完成」，不要点「移到废纸篓」。
3. 在一小时以内，打开「系统设置」→「隐私与安全性」（macOS 27 里叫「隐私与安全」），往下滚到「安全性」，点 GeoVoice 旁边的「仍要打开」。再问的话还是选打开，要密码就输入这台 Mac 的登录密码。以后就能直接打开了。看不到「仍要打开」的，先再打开一次 App，再回来看。这一步见[苹果的说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)。
4. 它先问服务器地址：填 `https://` 加服务器的公网 IP，就是在浏览器里打开网页用的那个地址，点「保存」。
5. 接着登录、给权限，见[Mac App](call-bridge/README.md#mac-app)。

不想用下载来的，也可以[自己编译](call-bridge/README.md#自己编译-mac-app)。

## 7 更多的设备和人

- 再登录一台电脑或手机：见[登录的设备](call-bridge/README.md#登录的设备)。
- 给家人朋友用：见[给别人用](call-bridge/README.md#给别人用)。每个人用自己的安卓手机和 SIM 卡。
- 平时怎么用、有哪些要注意的：见[使用说明](call-bridge/README.md)。

## 8 共享流量

不用的话，跳过这一步，它默认是关着的。

打开以后，你别的设备，例如 Mac，不管在哪里，都能借一台安卓手机的移动数据上网，网站看到的是手机的地址，不是 Wi-Fi 的。设备上要有代理软件，例如 Surge 或 Clash。手机**不需要 root**，也不用先开启打电话，不用打开「USB 调试」。

打开之前先想好：

- **数据都从服务器过。** 设备每下载 1 GB，服务器就收进 1 GB，再发出 1 GB。云服务商按流量收费的，发出去的那 1 GB 要另外付钱；按固定带宽买的不另外收，可是最快也只有买的那么快。
- **云服务商可能不许。** 有的条款里写着不许做代理、不许转发流量，违反了可能会关停服务器，短信和电话也一起停。你那一家是怎么写的，要自己先看，[这里](docs/share-mobile-data.md#6-条款和规定)有查到的条文。服务器放在家里的，没有这个问题。
- **会用掉 SIM 卡的流量。** 每台手机默认每天最多 2 GB、每月最多 20 GB，可以在网页上改。手机没有连着 Wi-Fi 时，数据进出都走这张卡，要算两份。
- **用这台服务器的每个人都能用**，各用各的手机。[安全与隐私](README.md#安全与隐私)里「共享流量」那几条，你自己先看，也请他们看。

### 打开

1. **服务器**：以前就装好了的，先在电脑上运行 `git pull --autostash`，换成新的源代码，见[更新](#更新)。然后打开 `private/settings`，把 `SHARE:=off` 改成 `SHARE:=on`。以前写的文件里没有这一项，就在最后加一行 `: "${SHARE:=on}"`。再部署一次：

   ```bash
   bash deploy/deploy.sh
   ```

   Caddy 会跟着重启，网页和手机要断开十几秒，再自己连上。最后有 `ok`，也没有说「共享流量还用不了」，就好了。

2. **安卓手机**：「通信中转」要 3.4 以上，旧的也要更新。在它的「共享流量」一栏里打开。手机问能不能发通知时，点允许，不然新加了设备时它没法告诉你。手机的移动数据要一直开着。
3. **设备**：在网页的「设置」→「共享流量」里添加设备，把网页给的代理放进设备上的代理软件。认得 `trojan://` 链接的软件可以直接导入链接，别的照参数填。再在那里写规则，让要走手机的网站走这个代理，[这里](docs/share-mobile-data.md#设备上的规则)有要注意的。密码只显示这一次，链接里也有它，都不要发给别人。
4. **试一下**：在网页上同一个地方测试，它会显示手机流量的地址和手机 Wi-Fi 的地址，两个不一样就对了。想在设备上也看一眼，就打开一个查 IP 的网站，看到的应该是手机流量的地址，也可能是一个更长的 IPv6 地址。只让几个网站走手机的，要先把这个查 IP 的网站也写进规则，不然看到的是设备自己网络的地址。

平时怎么用、有哪些要注意的，见[使用说明](call-bridge/README.md#共享流量)。

### 关掉

- 只是暂时不用：在网页上暂停，或者在手机上关掉。
- 这台服务器上都不用了：把 `SHARE` 改回 `off`，再运行一次 `bash deploy/deploy.sh`，为它装的程序和设置就都撤掉了。添加过的设备还记着，以后再打开，不用重新添加。

关掉以后，设备的代理软件里也要停用为它写的规则，不然要走手机的那些网站一直打不开。

### 服务器在家里的

照[别的服务器](#别的服务器)里「家里的服务器」那一行做好，应该就能用，还没有实际试过。要从外面连得到它；端口不是 443 也行，给设备的代理会跟着 `PUBLIC_ORIGIN` 里的地址和端口走，但是申请证书仍然要从外面连得到 443，见那张表里「端口不是 443」那一行。80 和 3478 端口是打电话用的，共享流量用不到。设备下载时，数据要从家里的宽带再传出去，所以最快只有宽带的上行速度。

## 遇到问题

| 看到的 | 怎么办 |
|---|---|
| `curl` 没有回答 `ok`，网页打不开 | 多半是 443 端口没有放行，证书拿不到。检查安全组，放行以后在服务器上运行 `systemctl restart caddy`，让它马上再试一次。还是不行，就在服务器上看 `journalctl -u caddy -n 30` 和 `systemctl status coturn` |
| 部署时说「读不到这台服务器的公网 IP」 | 不是阿里云 ECS；网卡不叫 `eth0`，或者它有两个 IP；或者创建服务器时「元数据访问模式」选了「仅加固模式」。照[别的服务器](#别的服务器)的前两行改 |
| 部署时有「不能启动」 | 后面写着原因。以前部署成功过的，可以先[退回上一版](#退回上一版) |
| 登录码不对，或者已经过期 | 再运行一次 `bash deploy/ticket.sh`。每次只有最后生成的那一个有效 |
| App 里说「没有连上」 | 看弹窗里写的原因。「连不上」：用这台手机的浏览器打开网址，看不到登录页，就是网络或服务器的问题。「配对码不对，或者已经过期」：照网页上现在显示的数字再填一次，过期了的先点「换一个新的」。「试的次数太多」：过 10 分钟再试 |
| 网页上写着「拨号手机不在线」 | 那台手机还没有开启打电话，或者重启后还没有解锁、没有连上 Wi-Fi |
| 没有「回声测试」按钮 | 同上。只连接了网页的手机，还只能收发短信 |
| App 的「打电话」一栏有 ⚠️ | 后面写着原因和办法，照着做。有「重试」的先点它；再不行就重启手机，连上 Wi-Fi，过几分钟再看 |
| 「这个浏览器打不了电话」 | 有的浏览器扩展会关掉网页通话（WebRTC）。在扩展里放行这个网站，或者换一个浏览器 |
| 接通了，但有一边听不到 | 这个型号的声音可能接不通。先确认网页没有静音、浏览器允许了麦克风，再试一次 |
| Mac 说 GeoVoice「已损坏，无法打开」 | 它和发布的不一样：下载不完整，解压时改动了文件，也可能被人改过。删掉，从[发布页](../../releases)重新下载，双击 zip 用 Mac 自带的功能解压。还是不行就[自己编译](call-bridge/README.md#自己编译-mac-app) |
| 部署时说「共享流量还用不了」，或者网页上说「服务器上管共享流量的程序没有运行」 | 短信和电话不受影响。在服务器上运行 `journalctl -u callbridge-share -u callbridge -u caddy -n 30` 看原因。里面没有错误的话，运行一次 `systemctl restart caddy` 再试。用自己的反向代理的，它也要转发 `/share`，见[下面](#不用脚本自己部署)的第 4 个程序 |
| 设备用共享流量打不开网站 | 在网页的「设置」→「共享流量」里，那台手机下面写着原因和办法 |
| 手机不让安装，说开发者没有经过验证 | Google 从 2027 年起会在各地[要求 App 的开发者登记身份](https://developer.android.com/developer-verification)，这个 App 没有登记。[用电脑安装](#用电脑安装)不受影响；也可以照手机的提示打开高级选项，等一天再装 |

都不行的话，到 [Issues](../../issues) 里说一声，写上手机型号、系统版本，和 App 里「打电话」一栏的整段文字。**发之前把电话号码、服务器地址和各种码遮住。**

## 别的服务器

下面这些是从代码和各系统的软件包里查出来的，**没有实际试过**。改过以后能用的话，欢迎告诉我们。

表里说的文件都在 `call-bridge` 文件夹里。先看好要改哪几处，[下载源代码](#下载源代码)以后、部署之前再改。

| 情况 | 要改的 |
|---|---|
| 不是阿里云 | `deploy/install.sh` 里 `PUBLIC_IP=` 那一行，直接写成 `PUBLIC_IP=203.0.113.10` |
| 网卡不叫 `eth0`，或者它有两个 IPv4 地址（例如 DigitalOcean） | 同一个文件里 `PRIVATE_IP=` 那一行，直接写成网卡上的地址，用 `ip -4 addr` 看。公网 IP 直接配在网卡上的，两个 IP 是一样的 |
| CentOS Stream 10 | 装 Node 和 coturn 的命令换成 `dnf -y install epel-release && dnf -y install nodejs24 coturn && ln -s node-24 /usr/bin/node` |
| Debian、Ubuntu | coturn 用 `apt install coturn` 装；`install.sh` 里的 `/etc/coturn/turnserver.conf` 全部改成 `/etc/turnserver.conf`，`root:coturn` 改成 `root:turnserver`。系统自带的 Node 太旧，从 NodeSource 装：`curl -fsSL https://deb.nodesource.com/setup_24.x \| bash - && apt install -y nodejs`。开着 ufw 防火墙的，用 `ufw allow 80,443/tcp && ufw allow 3478/udp` 放行端口 |
| Node 不在 `/usr/bin/node` | 建一个链接：`ln -s 实际的位置/node /usr/bin/node`。实际的位置不要在 `/root` 或 `/home` 里，也不要用 nvm，服务读不到那里 |
| 用域名 | 先把域名解析到服务器；在内地要先备案。`install.sh` 里的 `PUBLIC_ORIGIN=https://$PUBLIC_IP` 改成 `PUBLIC_ORIGIN=https://example.com`；`deploy/Caddyfile` 里两处 `@PUBLIC_IP@` 改成域名；`private/settings` 的 `CB_PUBLIC_IP` 也写域名。不要直接改服务器上的 `/etc/callbridge/callbridge.env`，下次部署会被覆盖 |
| 端口不是 443 | `PUBLIC_ORIGIN` 和 `Caddyfile` 里的网址都加上端口，例如 `https://example.com:8443`；`CB_PUBLIC_IP` 也带上端口，写成 `example.com:8443`。再放行这个端口。但是申请证书仍然要从外面连得到 443 |
| 443 已经有别的网站 | 不装这里的 Caddy。先在 `install.sh` 里删掉 `$NEW validate` 开头和 `install -m 644 Caddyfile.filled` 开头的两行，再把 `install -m 644 caddy.service callbridge.service` 里的 `caddy.service` 去掉。**不删的话，部署会停在那里，或者盖掉你原来的 Caddy 配置。** 然后在原来的反向代理里加一个网站，转发到 `127.0.0.1:8080`，要求见[下面](#不用脚本自己部署)。`PUBLIC_ORIGIN` 和 `CB_PUBLIC_IP` 照上面两行改成它的网址。最后只启动 coturn：`systemctl enable --now coturn`。用[共享流量](#8-共享流量)的，反向代理还要转发 `/share`，见下面的第 4 个程序 |
| 80 已经有别的网站 | 把 `server/turn.js` 里的 `:80` 和 `deploy/turnserver.conf` 的 `listening-port` 改成同一个别的端口，并放行它 |
| 8080 已经有别的程序 | 把 `install.sh` 里的 `PORT=8080` 和 `deploy/Caddyfile` 里的 `127.0.0.1:8080` 改成同一个别的端口，例如 8090 |
| 家里的服务器 | 要有真正的公网 IPv4，最好是固定的。会变的，要用域名（动态解析），并把 `install.sh` 里的 `TURN_HOST=$PUBLIC_IP` 也改成域名，不然 IP 一变就打不通电话。`PRIVATE_IP` 写它在局域网里的地址，路由器把外网的 TCP 80、TCP 443 和 UDP 3478 转发给它。很多宽带不开放 80 和 443。手机也在家里的话，路由器还要支持从里面访问自己的公网 IP（NAT 回环），不然连不上 |

### 不用脚本，自己部署

想用 Docker、别的系统，或者让 AI 助手帮你部署，需要知道的都在这里。一共三个程序，用[共享流量](#8-共享流量)的还有第四个：

**1. Node 程序**（`call-bridge/server`）

- Node 24 以上。先在这个文件夹里运行 `npm ci`，再用 `node --disable-warning=ExperimentalWarning server.js` 启动，工作目录就是这个文件夹。不要用 root 运行。正常时输出「已启动 127.0.0.1:8080」。
- 环境变量：

  | 名字 | 内容 |
  |---|---|
  | `PUBLIC_ORIGIN` | 必填。网页的地址，和浏览器地址栏里的一字不差，例如 `https://example.com` 或 `https://example.com:8443`。后面不能带路径 |
  | `STATE_DIRECTORY` | 必填。放数据库 `sms.db` 的文件夹，要先建好，属于运行它的用户，权限 `0700` |
  | `TURN_HOST` | 必填。coturn 的公网 IP 或域名，不带端口 |
  | `TURN_SECRET` | 必填。任意一串长的随机字符，和 coturn 的 `static-auth-secret` 相同，例如 `openssl rand -hex 32` 的输出 |
  | `PHONE_TOKEN_HASH` | 必填，但新装的手机用不到它。用 `openssl rand -hex 32 \| tr -d '\n' \| node hash.js` 生成。里面有 `$`，写进 shell 或 compose 文件时要加引号或转义 |
  | `PORT`、`HOST` | 可选，默认 `8080` 和 `127.0.0.1`。反向代理在别的机器或 Docker 网络里时，`HOST` 要写 `0.0.0.0`，不然它连不上；这时不要对公网放行这个端口 |
  | `BARK_KEY` | 可选。Bark 的 `.p8` 文件去掉首尾两行、连成一行。没有它就没有 iPhone 的通知 |
  | `SHARE_SOCKET` | 可选。第 4 个程序的 `control.sock` 在哪里，写完整的路径。没有它，网页上就没有「共享流量」 |

- 第一个登录码：用**同一个用户**、同样的 `STATE_DIRECTORY` 运行 `node ticket.js`。用 root 运行的话，数据库会变成 root 的，服务器就打不开了。
- 备份或搬家时先停掉它，再拷整个 `STATE_DIRECTORY` 文件夹，不要只拷 `sms.db`。

**2. 反向代理**，在 443 上提供 HTTPS，全部转发到 `http://127.0.0.1:8080`

- 要支持 WebSocket（`/ws/client` 和 `/ws/phone`）。`Origin`、`Cookie`、`Authorization` 和 `Sec-Fetch-Site` 原样传过去。
- 读超时要大于 5 分钟，因为手机的请求会挂着等消息。
- 最好和 Node 程序在同一台机器上，并把访客的 IP 加在 `X-Forwarded-For` 的最后。只有从 `127.0.0.1` 连过来的代理，程序才认这一项；在别的机器或 Docker 网络里时也能用，但是所有人输错配对码的次数会算在一起：10 分钟里一共错满 5 次，谁都要等一会儿才能配对手机。

**3. coturn**，照 `deploy/turnserver.conf` 配置，把里面的 `@…@` 换成自己的

- 地址是写在 `server/turn.js` 里的：TCP 80 和 UDP 3478。用 80 端口要有 `CAP_NET_BIND_SERVICE` 权限，见 `deploy/coturn-override.conf`。
- 49160 到 49660 端口不用放行。通话的两边都在这台服务器上中转，外面不会连它们。
- `denied-peer-ip` 和 `allowed-peer-ip` 要留着，不然别人可以拿它当跳板。

**4. 中转程序**（也在 `call-bridge/server`），只有用共享流量才要

- 用 `node share/relay.js` 启动，工作目录和第 1 个程序一样。它不需要网络，也不该读得到短信，所以最好用另一个用户运行，再像 `deploy/callbridge-share.service` 里那样限制它。
- 环境变量 `RUNTIME_DIRECTORY` 写一个文件夹的路径，要先建好，属于运行它的用户。它会在里面建两个 Unix socket：`control.sock` 给第 1 个程序；`http.sock` 给反向代理，`/share` 和 `/share/` 开头的请求都转发到这里，其他的照旧。
- 第 1 个程序和反向代理都要有权限写自己的那一个，不然连不上。用脚本部署、只有反向代理是自己的，就把反向代理的用户加进 `callbridge-share` 组再重启它，例如 `usermod -aG callbridge-share nginx && systemctl restart nginx`。
- 对反向代理的要求和第 2 个程序那里一样：支持 WebSocket，访客的 IP 加在 `X-Forwarded-For` 的最后，读超时大于 5 分钟。手机的连接用的不是 `websocket`，是 `Upgrade: geovoice-share`，也要原样传过去。

## 核对 APK

发布的 APK 都用同一个密钥签名。它的证书的 SHA-256 是：

```text
18:13:B4:26:A1:95:0D:B3:5B:87:0D:1F:CB:2A:0D:53:5B:54:AA:B7:5D:0F:54:77:99:F6:09:D0:21:62:AF:FD
```

装着 Android SDK 的话，可以这样核对下载来的文件。`apksigner` 在 SDK 的 `build-tools` 文件夹里，版本号换成你装的：

```bash
~/Library/Android/sdk/build-tools/36.1.0/apksigner verify --print-certs ~/Downloads/GeoVoice-3.4.apk
```

看「certificate SHA-256 digest」那一行。它用的是小写字母，也没有冒号，其余和上面一样就对了。不一样的不要装。

自己编译的 APK 签名不同，和发布的不能互相覆盖安装。要换的话，先在 App 的「打电话」里点「关闭」，等一分钟再卸载。卸载会清掉配对和 Telegram 的设置。

Mac App 没有这样的签名可以核对，不放心的话就[自己编译](call-bridge/README.md#自己编译-mac-app)。

## 更新

先更新服务器，再更新手机。

- **服务器和网页**：在电脑上，在 `call-bridge` 文件夹里运行下面两条。

  ```bash
  git pull --autostash
  ```

  ```bash
  bash deploy/deploy.sh
  ```

  第一条里出现 `conflicts` 的话，先不要部署：你照[别的服务器](#别的服务器)改过的那几行，新版本也改了。运行 `git reset --hard` 换成新版本的文件，再照那张表改一遍。原来改了什么，用 `git stash show -p` 看。`private` 文件夹不受影响。

- **安卓手机**：下载新的 APK，直接覆盖安装，设置都会留着。
- **Mac App**：先退出它，下载新的 zip，用里面的 GeoVoice 替换「应用程序」里旧的，再打开。macOS 会再拦一次，照[第 6 步](#6-装-mac-app)放行。登录和设置都会留着；如果又问服务器地址，照原来的填。自己编译的，在那台 Mac 的 `call-bridge` 文件夹里运行 `git pull --autostash`，再运行 `bash mac/build.sh`。

### 退回上一版

每次部署，服务器上以前的版本都留着。新版本有问题时，在服务器上运行：

```bash
cd /opt/callbridge && ls releases
```

名字是部署的日期和时间，最后一个是现在这一版。只改了设置又部署一次的，例如打开或关掉共享流量，也会多出一个，里面还是同一版。所以要按日期找到这次更新之前的那一个，把它的名字填进下面这条，再运行：

```bash
ln -sfn releases/20261231-153000 server && systemctl restart callbridge
```

打开了[共享流量](#8-共享流量)的，把最后的 `callbridge` 换成 `callbridge-share callbridge`，两个一起重启。退回到还没有共享流量的版本，它就停着，短信和电话照常。

## 不用了

- **安卓手机**：先在「打电话」里点「关闭」，等一分钟，App 改过的系统设置就恢复了，再卸载。你自己打开的「USB 调试」和「开发者选项」，要自己关掉。
- **服务器**：先确认连过它的每一台手机都在「通信中转」里点了「断开」，或者卸载了，别人的、在网页上移除过的都算。不然它们会继续把新短信发到这个 IP，而 IP 退掉以后会分给别人。Mac App 也要删掉，或者在菜单「GeoVoice」→「服务器地址…」里换成别的：它会打开那个地址上的网页，麦克风已经允许了，不会再问。用共享流量的设备，要从代理软件里删掉这个代理和为它写的规则，它们也会一直去连那个地址。用域名的，把域名的解析也删掉。再运行 `systemctl disable --now callbridge caddy coturn`，开着共享流量的，后面再加上 `callbridge-share`。短信和通话记录都在 `/var/lib/callbridge` 里，不要了就删掉它。服务器的磁盘快照里可能还有。
